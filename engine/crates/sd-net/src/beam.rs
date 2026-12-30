//! Beam's phones: 1.x's own join page (`beam/public`), served over HTTPS, and the light show sent
//! to every phone that has it open. The messages are the ones 1.x's server sends. Nothing here
//! changes the show from the network: the app is the only host.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{StatusCode, Uri, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};

const JOIN_PAGE: &str = include_str!("../../../../beam/public/join.html");
const JOIN_JS: &str = include_str!("../../../../beam/public/join.js");
const SETUP_PAGE: &str = include_str!("../../../../beam/public/setup.html");
const SETUP_JS: &str = include_str!("../../../../beam/public/setup.js");
const STYLE: &str = include_str!("../../../../beam/public/style.css");

pub const COLORS: [&str; 4] = ["white", "warm", "red", "blue"];
pub const PATTERNS: [&str; 4] = ["all", "alternate", "rolling", "random"];
/// The authority's name, as phones list it.
pub const CA_NAME: &str = "Screen Display Beam CA";
/// More than any room holds; past it a made-up id can't grow the list.
const MAX_PHONES: usize = 1000;
/// How long before the first beat, so every phone has it and has set its clock.
const LEAD_MS: u64 = 3000;

const FIRST: [&str; 16] = [
    "Turbo", "Wobbly", "Cosmic", "Sneaky", "Jolly", "Fuzzy", "Zippy", "Mighty", "Sleepy", "Bouncy", "Dizzy", "Lucky", "Spicy", "Groovy",
    "Sunny", "Quirky",
];
const SECOND: [&str; 16] = [
    "Otter", "Waffle", "Penguin", "Noodle", "Badger", "Muffin", "Llama", "Pickle", "Walrus", "Taco", "Gecko", "Biscuit", "Moose", "Mango",
    "Puffin", "Cactus",
];

pub struct BeamConfig {
    /// 0 picks a free port (tests). The setup page expects 8443 for HTTPS.
    pub http_port: u16,
    pub https_port: u16,
    /// The server's certificate and key, and the authority phones install, all PEM.
    pub cert: String,
    pub key: String,
    pub ca: String,
}

/// What the host sets and every phone follows, including phones that join later.
#[derive(Clone, Debug, PartialEq)]
pub struct Look {
    pub color: String,
    pub pattern: String,
    /// Flash the screen even on a phone with a light.
    pub screen_only: bool,
}

impl Default for Look {
    fn default() -> Self {
        Look { color: "white".into(), pattern: "all".into(), screen_only: false }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Phone {
    pub number: u32,
    pub name: String,
    pub online: bool,
}

struct Seat {
    phone: Phone,
    to: Option<mpsc::Sender<Event>>,
}

#[derive(Default)]
struct Room {
    seats: BTreeMap<String, Seat>,
    look: Look,
    next: u32,
}

impl Room {
    /// The phone's place, keeping its number and name across reconnects. `None` when full.
    fn seat(&mut self, id: &str) -> Option<&mut Seat> {
        if !self.seats.contains_key(id) {
            if self.seats.len() >= MAX_PHONES {
                self.seats.retain(|_, s| s.phone.online);
            }
            if self.seats.len() >= MAX_PHONES {
                return None;
            }
            self.next += 1;
            let n = self.next as usize;
            // Every pair differs for the first 256 phones.
            let name = format!("{} {}", FIRST[n % 16], SECOND[(n / 16 + n * 5) % 16]);
            self.seats.insert(id.into(), Seat { phone: Phone { number: self.next, name, online: false }, to: None });
        }
        self.seats.get_mut(id)
    }

    /// Sends a command to every connected phone, made for each from its number.
    fn tell(&self, make: impl Fn(u32) -> Value) -> usize {
        self.seats.values().filter(|s| s.to.as_ref().is_some_and(|to| to.try_send(command(make(s.phone.number))).is_ok())).count()
    }
}

fn command(data: Value) -> Event {
    Event::default().event("command").data(data.to_string())
}

/// What a phone is told about how to behave, on joining and on every change.
fn looks(look: &Look, number: u32) -> [Value; 3] {
    [
        json!({ "action": "lightMode", "mode": if look.screen_only { "screen" } else { "auto" } }),
        json!({ "action": "pattern", "pattern": look.pattern, "index": number }),
        json!({ "action": "color", "color": look.color }),
    ]
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

type Shared = Arc<Mutex<Room>>;

fn lock(room: &Shared) -> MutexGuard<'_, Room> {
    room.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone)]
struct App {
    room: Shared,
    https_port: u16,
    stop: watch::Receiver<bool>,
}

pub struct BeamServer {
    room: Shared,
    stop: watch::Sender<bool>,
    tasks: JoinSet<()>,
    pub http_port: u16,
    pub https_port: u16,
}

/// Binds, unless something already answers there: 1.x listens on IPv6 too, so macOS would let
/// both bind and split the phones between them.
async fn bind(port: u16) -> std::io::Result<TcpListener> {
    if port != 0 && TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.is_ok() {
        return Err(std::io::Error::new(std::io::ErrorKind::AddrInUse, format!("port {port} is in use")));
    }
    TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await
}

fn acceptor(cert: &str, key: &str) -> std::io::Result<TlsAcceptor> {
    let bad = |e: &dyn std::fmt::Display| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string());
    let chain = CertificateDer::pem_slice_iter(cert.as_bytes()).collect::<Result<Vec<_>, _>>().map_err(|e| bad(&e))?;
    let key = PrivateKeyDer::from_pem_slice(key.as_bytes()).map_err(|e| bad(&e))?;
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| bad(&e))?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map_err(|e| bad(&e))?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// Hands axum connections that have finished their TLS handshake. Handshakes run side by side,
/// so a phone that stalls holds up nobody else.
struct Tls {
    ready: mpsc::Receiver<(tokio_rustls::server::TlsStream<TcpStream>, SocketAddr)>,
    addr: SocketAddr,
}

impl axum::serve::Listener for Tls {
    type Io = tokio_rustls::server::TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.ready.recv().await {
            Some(c) => c,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        Ok(self.addr)
    }
}

async fn handshakes(listener: TcpListener, tls: TlsAcceptor, ready: mpsc::Sender<<Tls as Accepted>::Conn>) {
    loop {
        let Ok((tcp, from)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let (tls, ready) = (tls.clone(), ready.clone());
        tokio::spawn(async move {
            if let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_secs(10), tls.accept(tcp)).await {
                let _ = ready.send((stream, from)).await;
            }
        });
    }
}

trait Accepted {
    type Conn;
}

impl Accepted for Tls {
    type Conn = (tokio_rustls::server::TlsStream<TcpStream>, SocketAddr);
}

/// 1.x's page under this app's name, so the certificate a phone is told to trust is the one it got.
fn renamed(page: &str) -> String {
    page.replace("Lifepoint Beam Test CA", CA_NAME).replace("Lifepoint Beam", "Screen Display")
}

fn routes(app: App, secure: bool, ca: &str) -> Router {
    fn file(kind: &'static str, body: impl IntoResponse) -> Response {
        ([(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "no-store")], body).into_response()
    }
    let page = move || async move { file("text/html; charset=utf-8", renamed(if secure { JOIN_PAGE } else { SETUP_PAGE })) };
    let setup = || async { file("text/html; charset=utf-8", renamed(SETUP_PAGE)) };
    let ca = ca.to_string();
    Router::new()
        .route("/", get(page))
        .route("/join", get(page))
        .route("/install", get(setup))
        .route("/setup.html", get(setup))
        .route("/join.js", get(|| async { file("text/javascript; charset=utf-8", JOIN_JS) }))
        .route("/setup.js", get(|| async { file("text/javascript; charset=utf-8", SETUP_JS) }))
        .route("/style.css", get(|| async { file("text/css; charset=utf-8", STYLE) }))
        .route(
            "/ca.crt",
            get(move || async move {
                let head = [
                    (header::CONTENT_TYPE, "application/x-x509-ca-cert"),
                    (header::CONTENT_DISPOSITION, "attachment; filename=\"ScreenDisplayCA.crt\""),
                    (header::CACHE_CONTROL, "no-store"),
                ];
                (head, ca)
            }),
        )
        .route("/api/info", get(info))
        .route("/api/time", get(|| async { Json(json!({ "t": now_ms() })) }))
        .route("/api/events", get(events))
        .route("/api/report", post(report))
        // Phone video comes later; phones are told it is off, so this only answers politely.
        .route("/api/signal", post(|| async { Json(json!({ "ok": true })) }))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .with_state(app)
}

async fn info(State(app): State<App>) -> Json<Value> {
    let look = lock(&app.room).look.clone();
    Json(json!({
        "publicDomain": "",
        "httpsPort": app.https_port,
        "mode": "show",
        "settings": {
            "lightMode": if look.screen_only { "screen" } else { "auto" },
            "video": "off",
            "pattern": look.pattern,
            "color": look.color,
            "quality": "low",
        },
        "now": now_ms(),
    }))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64
}

/// Marks a phone gone when its stream is dropped, unless it has already reconnected.
struct Line {
    room: Shared,
    id: String,
    mine: mpsc::Sender<Event>,
    rx: mpsc::Receiver<Event>,
}

impl Drop for Line {
    fn drop(&mut self) {
        if let Some(seat) = lock(&self.room).seats.get_mut(&self.id)
            && seat.to.as_ref().is_some_and(|to| to.same_channel(&self.mine))
        {
            seat.to = None;
            seat.phone.online = false;
        }
    }
}

async fn events(State(app): State<App>, uri: Uri) -> Response {
    // The page's ids are plain letters and digits, so nothing needs decoding.
    let id = uri.query().unwrap_or_default().split('&').find_map(|p| p.strip_prefix("id=")).unwrap_or_default().to_string();
    if !valid_id(&id) {
        return (StatusCode::BAD_REQUEST, "missing id").into_response();
    }
    let (tx, rx) = mpsc::channel(64);
    {
        let mut room = lock(&app.room);
        let look = room.look.clone();
        let Some(seat) = room.seat(&id) else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
        let (number, name) = (seat.phone.number, seat.phone.name.clone());
        let hello = json!({ "id": id, "index": number, "name": name });
        let _ = tx.try_send(Event::default().retry(Duration::from_secs(1)).event("hello").data(hello.to_string()));
        let [light, pattern, color] = looks(&look, number);
        for m in [light, json!({ "action": "video", "on": false }), pattern, color, json!({ "action": "mode", "mode": "show" })] {
            let _ = tx.try_send(command(m));
        }
        seat.phone.online = true;
        seat.to = Some(tx.clone());
    }
    let line = Line { room: app.room.clone(), id, mine: tx, rx };
    // The stream ends when the server stops, or a graceful shutdown would wait for every phone.
    let stream = futures_util::stream::unfold((line, app.stop), |(mut line, mut stop)| async move {
        let event = tokio::select! {
            e = line.rx.recv() => e?,
            _ = stop.wait_for(|s| *s) => return None,
        };
        Some((Ok::<_, Infallible>(event), (line, stop)))
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10))).into_response()
}

async fn report(State(app): State<App>, Json(body): Json<Value>) -> Response {
    let id = body["id"].as_str().unwrap_or_default();
    if !valid_id(id) || lock(&app.room).seat(id).is_none() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    Json(json!({ "ok": true })).into_response()
}

impl BeamServer {
    pub async fn start(cfg: BeamConfig) -> std::io::Result<Self> {
        let tls = acceptor(&cfg.cert, &cfg.key)?;
        let plain = bind(cfg.http_port).await?;
        let secure = bind(cfg.https_port).await?;
        let (http_port, addr) = (plain.local_addr()?.port(), secure.local_addr()?);
        let room = Shared::default();
        let (stop, stopped) = watch::channel(false);
        let app = App { room: room.clone(), https_port: addr.port(), stop: stopped.clone() };
        let (ready_tx, ready) = mpsc::channel(64);
        let mut tasks = JoinSet::new();
        tasks.spawn(handshakes(secure, tls, ready_tx));
        let (router, mut done) = (routes(app.clone(), false, &cfg.ca), stopped.clone());
        tasks.spawn(async move {
            let _ = axum::serve(plain, router)
                .with_graceful_shutdown(async move {
                    let _ = done.wait_for(|s| *s).await;
                })
                .await;
        });
        let (router, mut done) = (routes(app, true, &cfg.ca), stopped);
        tasks.spawn(async move {
            let _ = axum::serve(Tls { ready, addr }, router)
                .with_graceful_shutdown(async move {
                    let _ = done.wait_for(|s| *s).await;
                })
                .await;
        });
        Ok(BeamServer { room, stop, tasks, http_port, https_port: addr.port() })
    }

    /// Every phone that has joined, in the order they came.
    pub fn phones(&self) -> Vec<Phone> {
        let mut all: Vec<Phone> = lock(&self.room).seats.values().map(|s| s.phone.clone()).collect();
        all.sort_by_key(|p| p.number);
        all
    }

    pub fn look(&self) -> Look {
        lock(&self.room).look.clone()
    }

    /// Unknown colors and patterns fall back to the first.
    pub fn set_look(&self, mut look: Look) {
        if !COLORS.contains(&look.color.as_str()) {
            look.color = COLORS[0].into();
        }
        if !PATTERNS.contains(&look.pattern.as_str()) {
            look.pattern = PATTERNS[0].into();
        }
        let mut room = lock(&self.room);
        let was = std::mem::replace(&mut room.look, look.clone());
        // A repeated light mode makes the page set its camera up again, so send only what changed.
        let changed = [was.screen_only != look.screen_only, was.pattern != look.pattern, was.color != look.color];
        for (i, _) in changed.iter().enumerate().filter(|(_, c)| **c) {
            room.tell(|n| looks(&look, n)[i].clone());
        }
    }

    /// Starts a steady beat on every connected phone, with 1.x's limits. Returns how many.
    pub fn start_show(&self, bpm: f64, seconds: f64, flashes: u32) -> usize {
        let bpm = if bpm.is_finite() { bpm.clamp(40.0, 220.0) } else { 120.0 };
        let seconds = if seconds.is_finite() { seconds.clamp(3.0, 600.0) } else { 30.0 };
        let flashes = flashes.clamp(1, 4);
        let step = 60000.0 / bpm;
        let beats: Vec<u64> = (0..).map(|i| (i as f64 * step).round() as u64).take_while(|t| *t as f64 <= seconds * 1000.0).collect();
        let beat_ms = step.round();
        let on_ms = (beat_ms * 0.25).round().clamp(30.0, 2500.0);
        let start_at = now_ms() + LEAD_MS;
        let room = lock(&self.room);
        let pattern = room.look.pattern.clone();
        room.tell(|n| {
            json!({ "action": "schedule", "startAt": start_at, "beats": beats, "onMs": on_ms, "flashes": flashes,
                "beatMs": beat_ms, "pattern": pattern, "index": n })
        })
    }

    pub fn stop_show(&self) {
        lock(&self.room).tell(|_| json!({ "action": "stopBeats" }));
    }

    /// One flash now.
    pub fn flash(&self) {
        let at = now_ms() + 60;
        lock(&self.room).tell(|_| json!({ "action": "flashNow", "at": at, "onMs": 120 }));
    }

    pub async fn stop(mut self) {
        let _ = self.stop.send(true);
        self.tasks.abort_all();
        while self.tasks.join_next().await.is_some() {}
    }
}
