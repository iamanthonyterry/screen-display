//! Beam's phones: 1.x's own join page (`beam/public`), served over HTTPS, and the light show sent
//! to every phone that has it open. The messages are the ones 1.x's server sends. Nothing here
//! changes the show from the network: the app is the only host. A phone can only name itself and
//! answer the quiz.

mod video;

use std::collections::{BTreeMap, VecDeque};
use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{StatusCode, Uri, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use sd_core::quiz::{Game, Phase, Question, QuizView, Standing, TEAMS};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::{AbortHandle, JoinSet};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::client::WebPkiServerVerifier;
use tokio_rustls::rustls::client::danger::ServerCertVerifier;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use tokio_rustls::rustls::{CertificateError, Error, RootCertStore, ServerConfig};

pub use video::Sample;

const JOIN_PAGE: &str = include_str!("../../../../beam/public/join.html");
const JOIN_JS: &str = include_str!("../../../../beam/public/join.js");
const SETUP_PAGE: &str = include_str!("../../../../beam/public/setup.html");
const SETUP_JS: &str = include_str!("../../../../beam/public/setup.js");
const STYLE: &str = include_str!("../../../../beam/public/style.css");

pub const COLORS: [&str; 4] = ["white", "warm", "red", "blue"];
pub const PATTERNS: [&str; 4] = ["all", "alternate", "rolling", "random"];
/// The sequencer's rows. A phone plays the row its join number falls in.
pub const GROUPS: usize = 4;
/// How much of a sequence a phone is sent at once. The app sends it again well before this runs out.
const SEQUENCE_MS: f64 = 120_000.0;
/// The authority's name, as phones list it.
pub const CA_NAME: &str = "Screen Display Beam CA";
/// More than any room holds; past it a made-up id can't grow the list.
const MAX_PHONES: usize = 1000;
/// How long before the first beat, so every phone has it and has set its clock.
const LEAD_MS: u64 = 3000;
/// Pictures waiting for the app, per phone: two seconds at 15 a second.
const QUEUE: usize = 30;
/// How often a phone whose video link is down is asked again, as 1.x does.
const ASK_AGAIN: Duration = Duration::from_secs(8);

const FIRST: [&str; 16] = [
    "Turbo", "Wobbly", "Cosmic", "Sneaky", "Jolly", "Fuzzy", "Zippy", "Mighty", "Sleepy", "Bouncy", "Dizzy", "Lucky", "Spicy", "Groovy",
    "Sunny", "Quirky",
];
const SECOND: [&str; 16] = [
    "Otter", "Waffle", "Penguin", "Noodle", "Badger", "Muffin", "Llama", "Pickle", "Walrus", "Taco", "Gecko", "Biscuit", "Moose", "Mango",
    "Puffin", "Cactus",
];

pub struct BeamConfig {
    /// The address phones send their video to: the one in the join link.
    pub ip: Ipv4Addr,
    /// 0 picks a free port (tests). The setup page expects 8443 for HTTPS.
    pub http_port: u16,
    pub https_port: u16,
    /// The server's certificate and key, and the authority phones install, all PEM.
    pub cert: String,
    pub key: String,
    pub ca: String,
    /// The organization's own name, when the certificate is a public one for it: phones then
    /// have nothing to install.
    pub domain: Option<String>,
    /// Kept up to date with the quiz, for the screen.
    pub quiz: QuizScreen,
}

/// The quiz as it stands, shared with whoever draws it.
pub type QuizScreen = Arc<Mutex<QuizView>>;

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
    /// The page's own id, which lasts as long as its tab.
    pub id: String,
    pub number: u32,
    pub name: String,
    pub online: bool,
    /// Its video link is up.
    pub video: bool,
    /// Its camera can't be shown: it offers no H.264.
    pub no_video: bool,
    /// The host is holding its light on.
    pub light: bool,
}

struct Seat {
    phone: Phone,
    to: Option<mpsc::Sender<Event>>,
    /// The host has its picture on the canvas.
    wanted: bool,
    /// It is on air, so it is asked for a sharper picture.
    sharp: bool,
    link: Option<Link>,
    /// When it was last asked for video.
    asked: Instant,
}

impl Seat {
    fn live(&self) -> bool {
        self.link.as_ref().is_some_and(|l| !l.task.is_finished())
    }
}

/// A phone's video connection; dropping it closes it.
struct Link {
    task: AbortHandle,
    again: Arc<Notify>,
}

impl Drop for Link {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A looping bar of sixteen steps per group, bit 0 first.
#[derive(Clone, Copy)]
struct Sequence {
    start_at: u64,
    bpm: f64,
    rows: [u16; GROUPS],
}

impl Sequence {
    /// The same grid at a new tempo, started so that now is still the same place in the bar.
    fn retimed(self, bpm: f64, now: u64) -> Self {
        if now <= self.start_at || bpm == self.bpm {
            return Sequence { bpm, ..self };
        }
        let into = ((now - self.start_at) as f64 * self.bpm / bpm) % (240_000.0 / bpm);
        Sequence { bpm, start_at: now - into.round() as u64, ..self }
    }

    /// What one phone is told to play. A row with nothing in it stops the phone, since the join
    /// page keeps its old beats when it is given none.
    fn command(&self, number: u32, now: u64) -> Value {
        let row = self.rows[(number as usize).saturating_sub(1) % GROUPS];
        if row == 0 {
            return json!({ "action": "stopBeats" });
        }
        // Four steps to a beat.
        let step = 15000.0 / self.bpm;
        // From the bar that is playing, so the message stays small however long it has run.
        let bar = step * 16.0;
        let start_at = self.start_at + ((now.saturating_sub(self.start_at) as f64 / bar).floor() * bar).round() as u64;
        let beats: Vec<u64> =
            (0..(SEQUENCE_MS / step) as u32).filter(|i| row >> (i % 16) & 1 == 1).map(|i| (f64::from(i) * step).round() as u64).collect();
        let on_ms = (step * 0.6).round().max(40.0);
        json!({ "action": "schedule", "startAt": start_at, "beats": beats, "onMs": on_ms, "flashes": 1,
            "beatMs": step.round(), "pattern": "all", "index": number })
    }
}

#[derive(Default)]
struct Room {
    game: Game,
    join: String,
    screen: QuizScreen,
    sequence: Option<Sequence>,
    seats: BTreeMap<String, Seat>,
    look: Look,
    next: u32,
    samples: VecDeque<Sample>,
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
            let phone = Phone { id: id.into(), number: self.next, name, online: false, video: false, no_video: false, light: false };
            self.seats.insert(id.into(), Seat { phone, to: None, wanted: false, sharp: false, link: None, asked: Instant::now() });
        }
        self.seats.get_mut(id)
    }

    /// Keeps a picture for the app. False, with that phone's pictures dropped, when it is behind.
    fn queue(&mut self, sample: Sample) -> bool {
        if self.samples.iter().filter(|s| s.id == sample.id).count() >= QUEUE {
            self.samples.retain(|s| s.id != sample.id);
            return false;
        }
        self.samples.push_back(sample);
        true
    }

    /// Sends a command to every connected phone, made for each from its number.
    fn tell(&self, make: impl Fn(u32) -> Value) -> usize {
        self.seats.values().filter(|s| s.to.as_ref().is_some_and(|to| to.try_send(command(make(s.phone.number))).is_ok())).count()
    }
}

impl Room {
    /// What phones call themselves, best score first.
    fn standings(&self) -> Vec<(&str, &str, u32)> {
        // Phones that left without scoring are not players.
        let mut all: Vec<_> = self
            .seats
            .values()
            .filter(|s| s.phone.online || self.game.score(&s.phone.id) > 0)
            .map(|s| (s.phone.id.as_str(), s.phone.name.as_str(), self.game.score(&s.phone.id)))
            .collect();
        all.sort_by(|a, b| b.2.cmp(&a.2).then(a.1.cmp(b.1)));
        all
    }

    /// Deals a connected phone into a team, in a team game.
    fn deal(&mut self, id: &str) {
        let here = self.seats.values().filter(|s| s.phone.online).map(|s| s.phone.id.as_str());
        self.game.deal(id, here);
    }

    /// Teams by their players' average score, so a bigger team has no edge. Best first.
    // shortcut: a late joiner's 0 pulls the average down; bank each question's average if that matters.
    fn team_standings(&self) -> Vec<(usize, u32)> {
        let players = self.standings();
        let mut all: Vec<_> = (0..self.game.teams())
            .map(|team| {
                let scores: Vec<u32> = players.iter().filter(|p| self.game.team_of(p.0) == Some(team)).map(|p| p.2).collect();
                (team, scores.iter().sum::<u32>() / scores.len().max(1) as u32)
            })
            .collect();
        all.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        all
    }

    fn view(&self, now: u64) -> QuizView {
        let g = &self.game;
        if g.phase() == Phase::Off {
            return QuizView::default();
        }
        let q = g.question();
        QuizView {
            phase: g.phase(),
            index: g.index(),
            total: g.total(),
            question: q.map(|q| q.text.clone()).unwrap_or_default(),
            answers: q.map(|q| q.answers.clone()).unwrap_or_default(),
            correct: q.map_or(0, |q| q.correct),
            counts: g.counts(),
            answered: g.answered(),
            players: self.seats.values().filter(|s| s.phone.online).count(),
            seconds_left: if g.phase() == Phase::Question { g.closes().saturating_sub(now).div_ceil(1000) } else { 0 },
            board: if g.teams() > 0 && g.phase() != Phase::Lobby {
                self.team_standings().into_iter().map(|(team, score)| Standing { name: TEAMS[team].into(), score }).collect()
            } else {
                self.standings().into_iter().take(10).map(|(_, name, score)| Standing { name: name.into(), score }).collect()
            },
            teams: g.teams(),
            join: self.join.clone(),
        }
    }

    /// What one phone is shown. The right answer is not sent while the question is open.
    fn quiz_for(&self, id: &str) -> Value {
        let g = &self.game;
        let board = self.standings();
        let rank = board.iter().position(|(seat, ..)| *seat == id).map(|i| i + 1);
        let phase = match g.phase() {
            Phase::Off => "idle",
            Phase::Lobby => "lobby",
            Phase::Question => "question",
            Phase::Reveal => "revealed",
            Phase::Scores | Phase::Final => "scores",
        };
        let q = g.question();
        let mine = g.team_of(id);
        let teams = self.team_standings();
        let team = mine.and_then(|mine| {
            let at = teams.iter().position(|t| t.0 == mine)?;
            Some(json!({ "index": mine, "name": TEAMS[mine], "score": teams[at].1, "rank": at + 1, "total": teams.len() }))
        });
        let scores: Vec<Value> = if !matches!(g.phase(), Phase::Scores | Phase::Final) {
            Vec::new()
        } else if g.teams() > 0 {
            teams.iter().map(|(t, score)| json!({ "name": TEAMS[*t], "score": score, "mine": Some(*t) == mine })).collect()
        } else {
            board.iter().take(5).map(|(seat, name, score)| json!({ "name": name, "score": score, "mine": *seat == id })).collect()
        };
        json!({
            "action": "quiz",
            "quiz": {
                "style": "game", "active": g.phase() != Phase::Off, "phase": phase, "final": g.phase() == Phase::Final,
                "index": g.index(), "total": g.total(),
                "question": q.map(|q| json!({ "id": g.closes(), "text": q.text, "options": q.answers })),
                "yourAnswer": g.answer_of(id), "yourScore": g.score(id), "gained": g.gained(id),
                "correct": q.filter(|_| g.phase() == Phase::Reveal).map(|q| q.correct),
                "closesAt": g.closes(), "rank": rank, "players": board.len(), "scores": scores, "team": team,
                "name": self.seats.get(id).map(|s| s.phone.name.as_str()),
            },
        })
    }

    /// Tells every phone where the quiz is, and the screen.
    fn push_quiz(&self) {
        let mode = json!({ "action": "mode", "mode": if self.game.phase() == Phase::Off { "show" } else { "quiz" } });
        for (id, seat) in &self.seats {
            if let Some(to) = &seat.to {
                let _ = to.try_send(command(mode.clone()));
                let _ = to.try_send(command(self.quiz_for(id)));
            }
        }
        self.show_quiz();
    }

    fn show_quiz(&self) {
        *self.screen.lock().unwrap_or_else(|e| e.into_inner()) = self.view(now_ms());
    }

    /// Moves the clock on: closes a question whose time is up or that everyone has answered.
    fn tick(&mut self, now: u64) {
        if self.game.phase() != Phase::Question {
            // The lobby's players come and go.
            self.show_quiz();
            return;
        }
        let online = || self.seats.values().filter(|s| s.phone.online);
        let all_in = online().next().is_some() && online().all(|s| self.game.has_answered(&s.phone.id));
        if now >= self.game.closes() || all_in {
            self.game.close();
            self.push_quiz();
        } else {
            self.show_quiz();
        }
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

fn held_light(on: bool) -> Value {
    json!({ "action": "light", "on": on })
}

fn quality(sharp: bool) -> Value {
    json!({ "action": "quality", "quality": if sharp { "high" } else { "low" } })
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
    ip: Ipv4Addr,
    domain: Option<String>,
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

/// Whether a phone would accept this certificate and key for `domain`: the chain ends at one of
/// `roots` (PEM), it covers the name, it is in date, and the key is its own.
pub fn check_certificate(cert: &str, key: &str, domain: &str, roots: &str) -> Result<(), String> {
    let chain = CertificateDer::pem_slice_iter(cert.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "The certificate file is not a PEM certificate.".to_string())?;
    let Some((leaf, rest)) = chain.split_first() else {
        return Err("The certificate file is not a PEM certificate.".into());
    };
    acceptor(cert, key).map_err(|_| "The private key does not belong to this certificate.".to_string())?;
    let mut store = RootCertStore::empty();
    store.add_parsable_certificates(CertificateDer::pem_slice_iter(roots.as_bytes()).flatten());
    let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(store), provider).build().map_err(|e| e.to_string())?;
    let name = ServerName::try_from(domain.to_string()).map_err(|e| e.to_string())?;
    verifier.verify_server_cert(leaf, rest, &name, &[], UnixTime::now()).map(|_| ()).map_err(|e| match e {
        Error::InvalidCertificate(CertificateError::UnknownIssuer) => {
            "Phones would not trust this certificate. Choose the full chain file (fullchain.pem) from a public authority.".into()
        }
        Error::InvalidCertificate(CertificateError::Expired | CertificateError::ExpiredContext { .. }) => {
            "This certificate has expired. Renew it, then choose it again.".into()
        }
        Error::InvalidCertificate(CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. }) => {
            format!("This certificate is not for {domain}.")
        }
        e => format!("This certificate cannot be used: {e}"),
    })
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
    // With a public certificate there is nothing to install: plain visits go to the named
    // address. Temporary, so a phone does not remember it once the name is gone.
    let join = app.domain.as_ref().map(|d| format!("https://{d}:{}/join", app.https_port));
    let router = Router::new()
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
        .route("/api/quiz/answer", post(answer))
        .route("/api/quiz/name", post(name))
        .route("/api/signal", post(signal).layer(DefaultBodyLimit::max(256 * 1024)))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .with_state(app);
    let Some(join) = join else {
        return router;
    };
    router.layer(axum::middleware::from_fn(move |request: axum::extract::Request, next: axum::middleware::Next| {
        let join = join.clone();
        async move {
            match request.uri().path() {
                "/ca.crt" | "/setup.js" => StatusCode::NOT_FOUND.into_response(),
                "/install" | "/setup.html" => Redirect::temporary(&join).into_response(),
                "/" | "/join" if !secure => Redirect::temporary(&join).into_response(),
                _ => next.run(request).await,
            }
        }
    }))
}

async fn info(State(app): State<App>) -> Json<Value> {
    let (look, mode) = {
        let room = lock(&app.room);
        (room.look.clone(), if room.game.phase() == Phase::Off { "show" } else { "quiz" })
    };
    Json(json!({
        "publicDomain": "",
        "httpsPort": app.https_port,
        "mode": mode,
        "settings": {
            "lightMode": if look.screen_only { "screen" } else { "auto" },
            "video": "off",
            "pattern": look.pattern,
            "color": look.color,
            "quality": "low",
        },
        "qualities": {
            "low": { "width": 640, "height": 480, "fps": 15, "bitrate": 1_200_000 },
            "high": { "width": 1280, "height": 720, "fps": 24, "bitrate": 4_000_000 },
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
            seat.link = None;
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
        let (look, sequence) = (room.look.clone(), room.sequence);
        let Some(seat) = room.seat(&id) else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
        let (number, name) = (seat.phone.number, seat.phone.name.clone());
        let hello = json!({ "id": id, "index": number, "name": name });
        let _ = tx.try_send(Event::default().retry(Duration::from_secs(1)).event("hello").data(hello.to_string()));
        let [light, pattern, color] = looks(&look, number);
        for m in [light, json!({ "action": "video", "on": seat.wanted }), pattern, color] {
            let _ = tx.try_send(command(m));
        }
        // After a reload or a drop, the phone picks up where its buttons say it is.
        let _ = tx.try_send(command(held_light(seat.phone.light)));
        let _ = tx.try_send(command(quality(seat.sharp)));
        if let Some(sequence) = sequence {
            let _ = tx.try_send(command(sequence.command(number, now_ms())));
        }
        seat.phone.online = true;
        seat.to = Some(tx.clone());
        room.deal(&id);
        let playing = room.game.phase() != Phase::Off;
        let _ = tx.try_send(command(json!({ "action": "mode", "mode": if playing { "quiz" } else { "show" } })));
        if playing {
            let _ = tx.try_send(command(room.quiz_for(&id)));
        }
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

/// A phone's offer of its camera. Only a phone the host asked for is answered.
async fn signal(State(app): State<App>, Json(body): Json<Value>) -> Response {
    let id = body["id"].as_str().unwrap_or_default().to_string();
    let asked = |room: &Room| room.seats.get(&id).is_some_and(|s| s.wanted && s.to.is_some());
    let offer = body["sdp"]["sdp"].as_str().unwrap_or_default();
    if body["kind"] != "offer" || !asked(&lock(&app.room)) {
        return Json(json!({ "ok": false })).into_response();
    }
    let Ok((rtc, socket, sdp, h264)) = video::answer(app.ip, offer).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut room = lock(&app.room);
    // The host may have changed its mind while the answer was made.
    if !asked(&room) {
        return Json(json!({ "ok": false })).into_response();
    }
    room.samples.retain(|s| s.id != id);
    let Some(seat) = room.seats.get_mut(&id) else { return StatusCode::BAD_REQUEST.into_response() };
    seat.phone.no_video = !h264;
    let again = Arc::new(Notify::new());
    let task = tokio::spawn(video::run(rtc, socket, app.room.clone(), id.clone(), again.clone())).abort_handle();
    seat.link = Some(Link { task, again });
    let answer = json!({ "sdp": { "type": "answer", "sdp": sdp }, "offerId": body["offerId"] });
    if let Some(to) = &seat.to {
        let _ = to.try_send(Event::default().event("answer").data(answer.to_string()));
    }
    Json(json!({ "ok": true })).into_response()
}

async fn answer(State(app): State<App>, Json(body): Json<Value>) -> Response {
    let id = body["id"].as_str().unwrap_or_default();
    let (Some(question), Some(option)) = (body["questionId"].as_u64(), body["option"].as_u64()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut room = lock(&app.room);
    // Only a phone that is in the room plays.
    if !room.seats.get(id).is_some_and(|s| s.phone.online) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": "Join first" }))).into_response();
    }
    let now = now_ms();
    if let Err(why) = room.game.answer(id, question, option as usize, now) {
        return Json(json!({ "ok": false, "error": why })).into_response();
    }
    let chosen = room.game.answer_of(id);
    room.tick(now);
    Json(json!({ "ok": true, "option": chosen })).into_response()
}

/// A player's own name, chosen in the lobby.
async fn name(State(app): State<App>, Json(body): Json<Value>) -> Response {
    let id = body["id"].as_str().unwrap_or_default();
    let words: Vec<&str> = body["name"].as_str().unwrap_or_default().split_whitespace().collect();
    let wanted: String = words.join(" ").chars().filter(|c| !c.is_control()).take(20).collect();
    let refuse = |why: &str| Json(json!({ "ok": false, "error": why })).into_response();
    let mut room = lock(&app.room);
    if room.game.phase() != Phase::Lobby {
        return refuse("The game has started");
    }
    if wanted.is_empty() {
        return refuse("Type a name");
    }
    if room.seats.values().any(|s| s.phone.online && s.phone.id != id && s.phone.name.eq_ignore_ascii_case(&wanted)) {
        return refuse("Someone has that name");
    }
    let Some(seat) = room.seats.get_mut(id) else { return StatusCode::BAD_REQUEST.into_response() };
    seat.phone.name = wanted.clone();
    if let Some(to) = seat.to.clone() {
        let _ = to.try_send(command(room.quiz_for(id)));
    }
    room.show_quiz();
    Json(json!({ "ok": true, "name": wanted })).into_response()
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
        let join = match &cfg.domain {
            Some(domain) => format!("{domain}:{}/join", addr.port()),
            None => format!("{}:{http_port}/join", cfg.ip),
        };
        let room: Shared = Arc::new(Mutex::new(Room { screen: cfg.quiz, join, ..Room::default() }));
        let (stop, stopped) = watch::channel(false);
        let app = App { room: room.clone(), https_port: addr.port(), ip: cfg.ip, domain: cfg.domain, stop: stopped.clone() };
        let (ready_tx, ready) = mpsc::channel(64);
        let mut tasks = JoinSet::new();
        tasks.spawn(handshakes(secure, tls, ready_tx));
        let clock = room.clone();
        tasks.spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(200)).await;
                let mut room = lock(&clock);
                if room.game.phase() != Phase::Off {
                    room.tick(now_ms());
                }
            }
        });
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
        let mut all: Vec<Phone> = lock(&self.room).seats.values().map(|s| Phone { video: s.live(), ..s.phone.clone() }).collect();
        all.sort_by_key(|p| p.number);
        all
    }

    /// Asks these phones for their video, and no others. Called again and again, so that a phone
    /// whose link has dropped is asked for a new one.
    pub fn want_video(&self, ids: &[String]) {
        let mut room = lock(&self.room);
        let mut gone = Vec::new();
        for (id, seat) in &mut room.seats {
            let wanted = ids.contains(id);
            if std::mem::replace(&mut seat.wanted, wanted) == wanted {
                if wanted && !seat.live() && !seat.phone.no_video && seat.asked.elapsed() > ASK_AGAIN {
                    seat.asked = Instant::now();
                    if let Some(to) = &seat.to {
                        let _ = to.try_send(command(json!({ "action": "reoffer" })));
                    }
                }
                continue;
            }
            seat.asked = Instant::now();
            if let Some(to) = &seat.to {
                let _ = to.try_send(command(json!({ "action": "video", "on": wanted })));
            }
            if !wanted {
                seat.link = None;
                gone.push(id.clone());
            }
        }
        room.samples.retain(|s| !gone.contains(&s.id));
    }

    /// Asks these phones for a full-screen picture, and the rest for a small one.
    pub fn sharpen(&self, ids: &[String]) {
        for (id, seat) in &mut lock(&self.room).seats {
            let sharp = ids.contains(id);
            if std::mem::replace(&mut seat.sharp, sharp) != sharp
                && let Some(to) = &seat.to
            {
                let _ = to.try_send(command(quality(sharp)));
            }
        }
    }

    /// Holds a phone's light on or off; `None` means every phone.
    pub fn set_light(&self, id: Option<&str>, on: bool) {
        for (seat_id, seat) in &mut lock(&self.room).seats {
            if id.is_none_or(|id| id == seat_id) {
                seat.phone.light = on;
                if let Some(to) = &seat.to {
                    let _ = to.try_send(command(held_light(on)));
                }
            }
        }
    }

    /// The pictures that have arrived since the last call.
    pub fn take_video(&self) -> Vec<Sample> {
        lock(&self.room).samples.drain(..).collect()
    }

    /// Asks a phone for a whole picture, when the decoder has nothing to build on.
    pub fn keyframe(&self, id: &str) {
        if let Some(link) = lock(&self.room).seats.get(id).and_then(|s| s.link.as_ref()) {
            link.again.notify_one();
        }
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
        // A new pattern would thin out the sequencer's steps on the phone, so give them again.
        if changed[1]
            && let Some(sequence) = room.sequence
        {
            let now = now_ms();
            room.tell(|n| sequence.command(n, now));
        }
    }

    /// Starts a steady beat on every connected phone, with 1.x's limits. Returns how many.
    pub fn start_show(&self, bpm: f64, seconds: f64, flashes: u32) -> usize {
        let bpm = if bpm.is_finite() { bpm.clamp(40.0, 240.0) } else { 120.0 };
        let seconds = if seconds.is_finite() { seconds.clamp(0.1, 750.0) } else { 30.0 };
        let flashes = flashes.clamp(1, 4);
        let step = 60000.0 / bpm;
        let beats: Vec<u64> = (0..).map(|i| (i as f64 * step).round() as u64).take_while(|t| *t as f64 <= seconds * 1000.0).collect();
        let beat_ms = step.round();
        let on_ms = (beat_ms * 0.25).round().clamp(30.0, 2500.0);
        let start_at = now_ms() + LEAD_MS;
        let mut room = lock(&self.room);
        room.sequence = None;
        let pattern = room.look.pattern.clone();
        room.tell(|n| {
            json!({ "action": "schedule", "startAt": start_at, "beats": beats, "onMs": on_ms, "flashes": flashes,
                "beatMs": beat_ms, "pattern": pattern, "index": n })
        })
    }

    /// Loops the sequencer's grid, or changes it while it plays without losing its place in the
    /// bar. Returns when its first step is, in Unix milliseconds.
    pub fn play_sequence(&self, bpm: f64, rows: &[u16]) -> u64 {
        let mut room = lock(&self.room);
        let now = now_ms();
        let bpm = if bpm.is_finite() { bpm.clamp(40.0, 220.0) } else { 120.0 };
        let rows = std::array::from_fn(|i| rows.get(i).copied().unwrap_or(0));
        let sequence = match room.sequence {
            Some(playing) => Sequence { rows, ..playing.retimed(bpm, now) },
            None => Sequence { start_at: now + LEAD_MS, bpm, rows },
        };
        room.sequence = Some(sequence);
        room.tell(|n| sequence.command(n, now));
        sequence.start_at
    }

    pub fn stop_show(&self) {
        let mut room = lock(&self.room);
        room.sequence = None;
        room.tell(|_| json!({ "action": "stopBeats" }));
    }

    /// Opens a quiz in the lobby.
    pub fn quiz_start(&self, questions: Vec<Question>, teams: usize) -> Result<(), String> {
        let mut room = lock(&self.room);
        room.game = Game::start(questions, teams)?;
        let here: Vec<String> = room.seats.values().filter(|s| s.phone.online).map(|s| s.phone.id.clone()).collect();
        for id in here {
            room.deal(&id);
        }
        room.sequence = None;
        room.tell(|_| json!({ "action": "stopBeats" }));
        room.push_quiz();
        Ok(())
    }

    /// Moves the quiz on a step.
    pub fn quiz_next(&self) {
        let mut room = lock(&self.room);
        room.game.next(now_ms());
        room.push_quiz();
    }

    pub fn quiz_end(&self) {
        let mut room = lock(&self.room);
        room.game = Game::default();
        room.push_quiz();
    }

    pub fn quiz_view(&self) -> QuizView {
        lock(&self.room).view(now_ms())
    }

    /// One flash now.
    pub fn flash(&self, on_ms: u32) {
        let on_ms = on_ms.clamp(30, 2500);
        let at = now_ms() + 60;
        lock(&self.room).tell(|_| json!({ "action": "flashNow", "at": at, "onMs": on_ms }));
    }

    pub async fn stop(mut self) {
        let _ = self.stop.send(true);
        self.tasks.abort_all();
        for seat in lock(&self.room).seats.values_mut() {
            seat.link = None;
        }
        while self.tasks.join_next().await.is_some() {}
    }
}

#[cfg(test)]
mod sequence_tests {
    use super::*;

    #[test]
    fn each_group_gets_its_own_steps() {
        let sequence = Sequence { start_at: 1000, bpm: 120.0, rows: [0b0101, 0, 0, 1 << 15] };
        // 120 a minute is 125 ms a step, and a bar is two seconds.
        let beats = |n| sequence.command(n, 0)["beats"].as_array().unwrap().iter().take(3).map(|v| v.as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(beats(1), [0, 250, 2000]);
        assert_eq!(beats(4), [1875, 3875, 5875]);
        assert_eq!(beats(5), beats(1));
        assert_eq!(sequence.command(2, 0)["action"], "stopBeats");
        // Eleven minutes in, it starts from the bar that is playing.
        let late = sequence.command(1, 1000 + 660_500);
        assert_eq!(late["startAt"], 1000 + 660_000);
        assert_eq!(late["beats"][1], 250);
        // A new tempo keeps the place: half way through the bar stays half way.
        let faster = sequence.retimed(240.0, 1000 + 1000);
        assert_eq!((faster.bpm, 2000 - faster.start_at), (240.0, 500));
    }
}
