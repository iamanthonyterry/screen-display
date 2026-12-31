//! The Canopy control connection, protocol 1 exactly as 1.1 serves it (`control-server.js`):
//!
//! - `GET /info` answers who this is, without pairing.
//! - `ws://<computer>:<port>/control`: the server says `hello` with a nonce; the client proves it
//!   has the pairing key with an HMAC of the nonce within 10 seconds. Then status on every change,
//!   events, commands with results, and preview pictures while asked.
//! - Browsers are refused (close 4003), five wrong keys from one address block it for a minute
//!   (4002), at most 8 connections (4005), and a new key drops every connection.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use sd_core::protocol::{self, AppInfo, PROTOCOL};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use crate::host;
use crate::hub::{Hub, Push};
use crate::key;

pub const DEFAULT_PORT: u16 = 8791;
pub const SERVICE_TYPE: &str = "_screendisplay._tcp.local.";
const MAX_MSG: usize = 64 * 1024;
const MAX_FAILS: u32 = 5;
const BLOCK: Duration = Duration::from_secs(60);
const AUTH_TIME: Duration = Duration::from_secs(10);
const MAX_CLIENTS: usize = 8;
const PING_EVERY: Duration = Duration::from_secs(15);

#[derive(Debug, Error)]
pub enum ControlError {
    #[error("the pairing key must be 12 letters and digits")]
    BadKey,
    #[error("port {0} is in use")]
    PortInUse(u16),
    #[error("the control connection could not start: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Clone, Debug)]
pub struct ControlConfig {
    /// 0 picks a free port (tests).
    pub port: u16,
    pub key: String,
    pub info: AppInfo,
    /// Where to listen: every network by default, as 1.1 does.
    pub bind: IpAddr,
    /// Announce over Bonjour (when built with the `bonjour` feature).
    pub bonjour: bool,
}

impl ControlConfig {
    pub fn new(key: impl Into<String>, info: AppInfo) -> Self {
        ControlConfig { port: DEFAULT_PORT, key: key.into(), info, bind: IpAddr::V4(Ipv4Addr::UNSPECIFIED), bonjour: true }
    }
}

/// A paired controller, as the status lists it.
#[derive(Clone, Debug)]
pub struct Client {
    pub id: u64,
    pub name: String,
    pub app: String,
    pub ip: IpAddr,
    pub since_ms: u64,
    pub preview: Option<(u32, u32)>,
}

#[derive(Default)]
struct Fail {
    n: u32,
    until: Option<Instant>,
}

/// A preview picture for clients that asked for one.
#[derive(Clone)]
struct Preview {
    msg: Utf8Bytes,
}

struct Shared {
    hub: Hub,
    info: AppInfo,
    key: Mutex<String>,
    /// Bumped by a new key: every connection closes.
    generation: watch::Sender<u64>,
    clients: Mutex<HashMap<u64, Client>>,
    fails: Mutex<HashMap<IpAddr, Fail>>,
    seq: AtomicU64,
    preview: broadcast::Sender<Preview>,
    /// Told whenever the list of clients changes, so the status can be sent again.
    clients_changed: broadcast::Sender<()>,
    /// How the app says its outputs, web remote and Beam stand; none without an app.
    report: Mutex<Option<Value>>,
    /// What controllers asked the app to do, oldest first.
    requests: Mutex<Requests>,
    /// The number of the last request the app has acted on and reported back.
    done: watch::Sender<u64>,
}

#[derive(Default)]
struct Requests {
    waiting: Vec<(u64, Value)>,
    last: u64,
    taken: u64,
}

/// Long enough for Beam to make its certificates the first time.
const APP_TIME: Duration = Duration::from_secs(10);

/// More waiting than this and the app has stopped taking them.
const MAX_REQUESTS: usize = 64;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Shared {
    fn client_list(&self) -> Value {
        let mut list: Vec<Client> = lock(&self.clients).values().cloned().collect();
        list.sort_by_key(|c| c.id);
        Value::Array(
            list.iter()
                .map(|c| json!({ "id": format!("k{}", c.id), "name": c.name, "app": c.app, "ip": c.ip.to_string(), "since": c.since_ms }))
                .collect(),
        )
    }

    fn status(&self) -> Value {
        let show = self.hub.show();
        let mut status = protocol::status(&show, &self.info, self.client_list());
        if let Some(report) = lock(&self.report).as_ref() {
            status["output"] = report["output"].clone();
            status["beam"] = report["beam"].clone();
            status["canvas"]["remote"] = report["remote"].clone();
        }
        status
    }
}

pub struct ControlServer {
    shared: Arc<Shared>,
    addr: SocketAddr,
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
    #[cfg(feature = "bonjour")]
    bonjour: Option<mdns_sd::ServiceDaemon>,
}

impl ControlServer {
    pub async fn start(cfg: ControlConfig, hub: Hub) -> Result<Self, ControlError> {
        if !key::is_key(&cfg.key) {
            return Err(ControlError::BadKey);
        }
        let listener = match tokio::net::TcpListener::bind((cfg.bind, cfg.port)).await {
            Ok(l) => l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err(ControlError::PortInUse(cfg.port)),
            Err(e) => return Err(e.into()),
        };
        let addr = listener.local_addr()?;
        let shared = Arc::new(Shared {
            hub,
            info: cfg.info.clone(),
            key: Mutex::new(key::normalize(&cfg.key)),
            generation: watch::channel(0).0,
            clients: Mutex::new(HashMap::new()),
            fails: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(0),
            preview: broadcast::channel(4).0,
            clients_changed: broadcast::channel(16).0,
            report: Mutex::default(),
            requests: Mutex::default(),
            done: watch::channel(0).0,
        });
        let app = Router::new().route("/", get(info)).route("/info", get(info)).route("/control", get(upgrade)).with_state(shared.clone());
        let (stop, mut stopped) = watch::channel(false);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
                .with_graceful_shutdown(async move {
                    let _ = stopped.wait_for(|s| *s).await;
                })
                .await;
        });
        #[cfg(feature = "bonjour")]
        let bonjour = cfg.bonjour.then(|| announce(&cfg.info, addr.port())).flatten();
        Ok(ControlServer {
            shared,
            addr,
            stop,
            task,
            #[cfg(feature = "bonjour")]
            bonjour,
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// The paired controllers.
    pub fn clients(&self) -> Vec<Client> {
        let mut list: Vec<Client> = lock(&self.shared.clients).values().cloned().collect();
        list.sort_by_key(|c| c.id);
        list
    }

    /// Takes the app's latest report and tells controllers what changed.
    pub fn report(&self, next: Value) {
        let before = lock(&self.shared.report).replace(next.clone());
        // The app acts on what it took before it reports, so those are done now.
        let taken = lock(&self.shared.requests).taken;
        self.shared.done.send_if_modified(|d| std::mem::replace(d, taken) != taken);
        if before.as_ref() == Some(&next) {
            return;
        }
        let events = before.map(|b| host::events(&b, &next)).unwrap_or_default();
        self.shared.hub.emit(events);
    }

    pub fn take_requests(&self) -> Vec<Value> {
        let mut requests = lock(&self.shared.requests);
        if let Some((n, _)) = requests.waiting.last() {
            requests.taken = *n;
        }
        std::mem::take(&mut requests.waiting).into_iter().map(|(_, r)| r).collect()
    }

    /// A new pairing key: every connection closes and must pair again.
    pub fn set_key(&self, k: &str) -> Result<(), ControlError> {
        if !key::is_key(k) {
            return Err(ControlError::BadKey);
        }
        *lock(&self.shared.key) = key::normalize(k);
        self.shared.generation.send_modify(|g| *g += 1);
        Ok(())
    }

    /// The most frames a second and the widest picture any client asked for, or None.
    pub fn preview_wanted(&self) -> Option<(u32, u32)> {
        lock(&self.shared.clients).values().filter_map(|c| c.preview).reduce(|a, b| (a.0.max(b.0), a.1.max(b.1)))
    }

    /// Sends a JPEG of the output to clients that asked for a preview, each at no more than its
    /// own frame rate. A client that can't keep up misses frames instead of building a queue.
    pub fn send_preview(&self, jpeg: &[u8], w: u32, h: u32) {
        use base64_lite::encode;
        let msg = json!({ "t": "preview", "jpeg": encode(jpeg), "w": w, "h": h, "at": now_ms() }).to_string();
        let _ = self.shared.preview.send(Preview { msg: msg.into() });
    }

    pub async fn stop(self) {
        let _ = self.stop.send(true);
        self.shared.generation.send_modify(|g| *g += 1);
        #[cfg(feature = "bonjour")]
        if let Some(d) = self.bonjour {
            let _ = d.shutdown();
        }
        let _ = self.task.await;
    }
}

#[cfg(feature = "bonjour")]
fn announce(info: &AppInfo, port: u16) -> Option<mdns_sd::ServiceDaemon> {
    let daemon = mdns_sd::ServiceDaemon::new().ok()?;
    let computer = if info.computer.is_empty() { "screen-display".to_string() } else { info.computer.clone() };
    let host: String = computer.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let props = [("protocol", PROTOCOL.to_string()), ("version", info.version.clone())];
    let service =
        mdns_sd::ServiceInfo::new(SERVICE_TYPE, &format!("Screen Display on {computer}"), &format!("{host}.local."), "", port, &props[..])
            .ok()?
            .enable_addr_auto();
    daemon.register(service).ok()?;
    Some(daemon)
}

async fn info(State(s): State<Arc<Shared>>) -> Response {
    // Enough to show in a list of found computers; nothing about the show.
    let body = json!({ "app": s.info.app, "name": s.info.name, "version": s.info.version, "protocol": PROTOCOL });
    ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

async fn upgrade(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(s): State<Arc<Shared>>,
) -> Response {
    // A web page can open WebSockets to any address. Show controllers send no Origin; browsers always do.
    let browser = headers.contains_key(header::ORIGIN);
    ws.max_message_size(MAX_MSG).on_upgrade(move |socket| async move {
        if browser {
            close(socket, 4003, "browsers are not allowed").await;
        } else {
            connection(s, socket, peer.ip()).await;
        }
    })
}

async fn close(mut socket: WebSocket, code: u16, reason: &'static str) {
    let _ = socket.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await;
}

fn text(v: &Value) -> Message {
    Message::Text(v.to_string().into())
}

/// Removes the client from the list when the connection ends, however it ends.
struct Registered {
    shared: Arc<Shared>,
    id: u64,
}

impl Drop for Registered {
    fn drop(&mut self) {
        if lock(&self.shared.clients).remove(&self.id).is_some() {
            let _ = self.shared.clients_changed.send(());
        }
    }
}

async fn connection(s: Arc<Shared>, mut socket: WebSocket, ip: IpAddr) {
    if lock(&s.clients).len() >= MAX_CLIENTS {
        return close(socket, 4005, "too many connections").await;
    }
    let mut generation = s.generation.subscribe();
    generation.mark_unchanged();
    let nonce = key::new_nonce();
    let hello =
        json!({ "t": "hello", "app": s.info.app, "name": s.info.name, "version": s.info.version, "protocol": PROTOCOL, "nonce": nonce });
    if socket.send(text(&hello)).await.is_err() {
        return;
    }

    // ---- pairing ----
    let deadline = tokio::time::Instant::now() + AUTH_TIME;
    let auth = loop {
        let msg = tokio::select! {
            m = socket.recv() => m,
            _ = tokio::time::sleep_until(deadline) => return close(socket, 4001, "no pairing key").await,
        };
        let Some(Ok(msg)) = msg else { return };
        let Message::Text(t) = msg else { continue };
        let Ok(m) = serde_json::from_str::<Value>(&t) else { continue };
        if m["t"] == "auth" {
            break m;
        }
    };
    match check_auth(&s, ip, &nonce, auth["proof"].as_str().unwrap_or("")) {
        AuthResult::Ok => {}
        AuthResult::Blocked => {
            let _ = socket.send(text(&json!({ "t": "auth", "ok": false, "error": "Too many wrong keys. Wait a minute." }))).await;
            return close(socket, 4002, "wait").await;
        }
        AuthResult::Wrong => {
            let _ = socket.send(text(&json!({ "t": "auth", "ok": false, "error": "Wrong pairing key" }))).await;
            return close(socket, 4001, "wrong key").await;
        }
    }
    let id = s.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let short = |v: &Value, n: usize| v.as_str().unwrap_or("").chars().take(n).collect::<String>();
    lock(&s.clients)
        .insert(id, Client { id, name: short(&auth["name"], 80), app: short(&auth["client"], 40), ip, since_ms: now_ms(), preview: None });
    let _registered = Registered { shared: s.clone(), id };
    let mut pushes = s.hub.subscribe();
    let mut client_changes = s.clients_changed.subscribe();
    let mut previews = s.preview.subscribe();
    let _ = s.clients_changed.send(());
    if socket.send(text(&json!({ "t": "auth", "ok": true }))).await.is_err() {
        return;
    }
    if socket.send(text(&json!({ "t": "status", "status": s.status() }))).await.is_err() {
        return;
    }

    // ---- paired ----
    let (mut tx, mut rx) = socket.split();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut alive = true;
    let mut last_preview: Option<tokio::time::Instant> = None;
    loop {
        let out: Option<Message> = tokio::select! {
            m = rx.next() => {
                let Some(Ok(m)) = m else { break };
                match m {
                    Message::Text(t) => match on_message(&s, id, &t) {
                        Answer::Now(m) => m,
                        // The next command isn't read until this one is in effect.
                        Answer::Asked(n, m) => Some(finish(&s, n, &m).await),
                    },
                    Message::Pong(_) => { alive = true; None }
                    Message::Close(_) => break,
                    _ => None,
                }
            }
            p = pushes.recv() => match p {
                Ok(Push::Event(name, detail)) => {
                    let mut ev = json!({ "t": "event", "name": name, "at": now_ms() });
                    if !detail.is_null() { ev["detail"] = detail; }
                    Some(text(&ev))
                }
                // A lagging client gets the whole status again, which is all it needs.
                Ok(Push::Changed) | Err(broadcast::error::RecvError::Lagged(_)) => Some(text(&json!({ "t": "status", "status": s.status() }))),
                Err(broadcast::error::RecvError::Closed) => break,
            },
            c = client_changes.recv() => match c {
                Ok(()) | Err(broadcast::error::RecvError::Lagged(_)) => Some(text(&json!({ "t": "status", "status": s.status() }))),
                Err(broadcast::error::RecvError::Closed) => break,
            },
            p = previews.recv() => {
                let Ok(p) = p else { continue };
                let fps = lock(&s.clients).get(&id).and_then(|c| c.preview).map(|(f, _)| f);
                match fps {
                    Some(f) if last_preview.is_none_or(|t| t.elapsed() >= Duration::from_millis(1000 / f as u64).saturating_sub(Duration::from_millis(20))) => {
                        last_preview = Some(tokio::time::Instant::now());
                        Some(Message::Text(p.msg))
                    }
                    _ => None,
                }
            }
            _ = ping.tick() => {
                if !alive { break }
                alive = false;
                Some(Message::Ping(Default::default()))
            }
            _ = generation.changed() => {
                let _ = tx.send(Message::Close(Some(CloseFrame { code: 4001, reason: "new pairing key".into() }))).await;
                break;
            }
        };
        if let Some(m) = out
            && tx.send(m).await.is_err()
        {
            break;
        }
    }
}

enum AuthResult {
    Ok,
    Wrong,
    Blocked,
}

fn check_auth(s: &Shared, ip: IpAddr, nonce: &str, proof: &str) -> AuthResult {
    let mut fails = lock(&s.fails);
    let f = fails.entry(ip).or_default();
    if f.until.is_some_and(|u| Instant::now() < u) {
        return AuthResult::Blocked;
    }
    let want = lock(&s.key).clone();
    if !key::proof_matches(&want, nonce, proof) {
        f.n += 1;
        if f.n >= MAX_FAILS {
            f.n = 0;
            f.until = Some(Instant::now() + BLOCK);
        }
        return AuthResult::Wrong;
    }
    fails.remove(&ip);
    AuthResult::Ok
}

enum Answer {
    Now(Option<Message>),
    /// Handed to the app as request `n`; the result waits until it has acted.
    Asked(u64, Value),
}

fn failed(cid: String, error: impl Into<String>) -> Message {
    text(&json!({ "t": "result", "id": cid, "ok": false, "error": error.into() }))
}

/// Waits for the app to act on request `n`, then answers by how things stand.
async fn finish(s: &Shared, n: u64, m: &Value) -> Message {
    let cid = protocol::command_id(m);
    let mut done = s.done.subscribe();
    let acted = tokio::time::timeout(APP_TIME, done.wait_for(|d| *d >= n)).await.is_ok();
    if !acted {
        // Withdrawn, so that it can't happen later, after Canopy has given up on it.
        lock(&s.requests).waiting.retain(|(k, _)| *k != n);
        return failed(cid, "Screen Display did not respond");
    }
    let report = lock(&s.report).clone().unwrap_or_default();
    let once = matches!(m["c"].as_str(), Some("beam.start" | "beam.stop" | "beam.flash"));
    match host::run(&report, m) {
        Some(Err(error)) => failed(cid, error),
        Some(Ok(Some(_))) if !once => failed(cid, host::why(&report, m)),
        _ => text(&json!({ "t": "result", "id": cid, "ok": true })),
    }
}

/// One message from a paired client: what to send back, or what to wait for.
fn on_message(s: &Shared, id: u64, t: &str) -> Answer {
    let Ok(m) = serde_json::from_str::<Value>(t) else { return Answer::Now(None) };
    if m["t"] == "cmd" {
        let report = lock(&s.report);
        if let Some(Ok(Some(request))) = report.as_ref().and_then(|r| host::run(r, &m)) {
            drop(report);
            let mut requests = lock(&s.requests);
            if requests.waiting.len() >= MAX_REQUESTS {
                return Answer::Now(Some(failed(protocol::command_id(&m), "Screen Display is busy")));
            }
            requests.last += 1;
            let n = requests.last;
            requests.waiting.push((n, request));
            return Answer::Asked(n, m);
        }
    }
    Answer::Now(reply_to(s, id, t, &m))
}

fn reply_to(s: &Shared, id: u64, t: &str, m: &Value) -> Option<Message> {
    match m["t"].as_str()? {
        "ping" => Some(text(&json!({ "t": "pong" }))),
        "cmd" => {
            let cid = protocol::command_id(m);
            let reply = |ok: bool, already: bool| {
                let mut r = json!({ "t": "result", "id": cid, "ok": ok });
                if already {
                    r["already"] = json!(true);
                }
                Some(text(&r))
            };
            match m["c"].as_str().unwrap_or("") {
                // about this connection only
                "status.get" => {
                    let _ = s.clients_changed.send(());
                    reply(true, false)
                }
                "preview.start" => {
                    let int = |k: &str, lo: u64, hi: u64, d: u64| match &m[k] {
                        Value::Null => Some(d),
                        v => v.as_u64().filter(|n| (lo..=hi).contains(n)),
                    };
                    let (Some(fps), Some(width)) = (int("fps", 1, 5, 2), int("width", 160, 960, 480)) else {
                        return Some(text(
                            &json!({ "t": "result", "id": cid, "ok": false, "error": "fps is 1 to 5 and width is 160 to 960" }),
                        ));
                    };
                    let want = Some((fps as u32, width as u32));
                    let already = lock(&s.clients).get_mut(&id).map(|c| std::mem::replace(&mut c.preview, want) == want).unwrap_or(false);
                    reply(true, already)
                }
                "preview.stop" => {
                    let already = lock(&s.clients).get_mut(&id).map(|c| c.preview.take().is_none()).unwrap_or(true);
                    reply(true, already)
                }
                _ => match lock(&s.report).as_ref().and_then(|r| host::run(r, m)) {
                    // Requests went to the app above, so this is "already" or a refusal.
                    Some(Ok(_)) => reply(true, true),
                    Some(Err(error)) => Some(failed(cid, error)),
                    None => s.hub.handle_protocol(t).map(|r| text(&r)),
                },
            }
        }
        _ => None,
    }
}

/// Standard base64, enough for preview pictures, so the crate needs no extra dependency.
mod base64_lite {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn encode(b: &[u8]) -> String {
        let mut out = String::with_capacity(b.len().div_ceil(3) * 4);
        for c in b.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            for i in 0..4 {
                if i <= c.len() {
                    out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
                } else {
                    out.push('=');
                }
            }
        }
        out
    }

    #[cfg(test)]
    #[test]
    fn known_values() {
        assert_eq!(encode(b""), "");
        assert_eq!(encode(b"f"), "Zg==");
        assert_eq!(encode(b"fo"), "Zm8=");
        assert_eq!(encode(b"foo"), "Zm9v");
        assert_eq!(encode(b"foobar"), "Zm9vYmFy");
    }
}
