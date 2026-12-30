//! The web remote: 1.x's own page (`remote.html`), served on the local network. A phone or iPad
//! signs in with a PIN and draws on the show. The page speaks the same messages as with 1.x,
//! except for what is under the drawing: not WebRTC, but JPEG pictures over the same socket, one
//! at a time, the next only after the page says it has shown the last.
//
// shortcut: JPEG takes far more bandwidth than video (10 Mbit/s a device on the test pattern, more
// on a real camera); use H.264 over WebRTC if a venue's Wi-Fi can't carry it.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use sd_core::layer::{Background, LayerKind, Rect};
use sd_core::{Command, Point, Rgba, Show, Stroke};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::hub::Hub;

const PAGE: &str = include_str!("../../../../remote.html");
const MAX_MSG: usize = 64 * 1024;
const MAX_FAILS: u32 = 5;
const BLOCK: Duration = Duration::from_secs(60);
const AUTH_TIME: Duration = Duration::from_secs(10);
const MAX_VIEWERS: usize = 16;
/// How often a viewer is brought up to date with what others drew.
const SYNC_EVERY: Duration = Duration::from_millis(33);
/// A device that locked or left the network says nothing; one silent this long is dropped.
const PING_EVERY: Duration = Duration::from_secs(15);
const SILENT: Duration = Duration::from_secs(35);

/// Says whether a PIN is the right one. It may be slow on purpose (scrypt).
pub type CheckPin = Arc<dyn Fn(&str) -> bool + Send + Sync>;

pub struct RemoteConfig {
    /// 0 picks a free port (tests).
    pub port: u16,
    pub check: CheckPin,
    /// Shared, so a change reaches devices that are already connected.
    pub page: Arc<Mutex<Page>>,
}

/// How the page is set up.
#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    /// Which pens and tools the page shows; `None` for all of them.
    pub pens: Option<Vec<usize>>,
    pub tools: Option<Vec<String>>,
    pub notes_side: String,
}

impl Page {
    fn web(&self) -> Value {
        let pens = self.pens.clone().unwrap_or_else(|| (0..sd_core::pens::PENS.len()).collect());
        // 1.x serves the same page and has no redo, so the page shows the button only when told.
        let mut web = json!({ "pens": pens, "redo": true });
        if let Some(tools) = &self.tools {
            web["tools"] = json!(tools);
        }
        web
    }
}

#[derive(Default)]
struct Fail {
    n: u32,
    until: Option<Instant>,
}

struct Shared {
    hub: Hub,
    cfg: RemoteConfig,
    fails: Mutex<HashMap<IpAddr, Fail>>,
    viewers: Mutex<HashSet<u64>>,
    seq: Mutex<u64>,
    stop: watch::Sender<bool>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct RemoteServer {
    shared: Arc<Shared>,
    addr: SocketAddr,
    task: JoinHandle<()>,
}

impl RemoteServer {
    pub async fn start(cfg: RemoteConfig, hub: Hub) -> std::io::Result<Self> {
        // 1.x listens on IPv6 too, so macOS would let both bind and split the devices between them.
        if cfg.port != 0 && tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, cfg.port)).await.is_ok() {
            return Err(std::io::ErrorKind::AddrInUse.into());
        }
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, cfg.port)).await?;
        let addr = listener.local_addr()?;
        let shared = Arc::new(Shared {
            hub,
            cfg,
            fails: Mutex::default(),
            viewers: Mutex::default(),
            seq: Mutex::new(0),
            stop: watch::channel(false).0,
        });
        let app = Router::new().route("/", get(root)).with_state(shared.clone());
        let mut stopped = shared.stop.subscribe();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
                .with_graceful_shutdown(async move {
                    let _ = stopped.wait_for(|s| *s).await;
                })
                .await;
        });
        Ok(RemoteServer { shared, addr, task })
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// Signed-in devices.
    pub fn viewers(&self) -> usize {
        lock(&self.shared.viewers).len()
    }

    pub async fn stop(self) {
        let _ = self.shared.stop.send(true);
        let _ = self.task.await;
    }
}

/// The page, or the page's socket: 1.x serves both at `/`.
async fn root(
    State(s): State<Arc<Shared>>,
    ConnectInfo(from): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let Ok(ws) = ws else {
        let head = [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ];
        return (head, PAGE).into_response();
    };
    // Other web sites open in a browser on this network must not be able to connect.
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|o| o.to_str().ok())
        && origin.split_once("://").map(|(_, h)| h) != host
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(MAX_MSG).on_upgrade(move |socket| serve(s, socket, from.ip()))
}

async fn send(socket: &mut WebSocket, m: Message) -> bool {
    matches!(tokio::time::timeout(PING_EVERY, socket.send(m)).await, Ok(Ok(())))
}

async fn say(socket: &mut WebSocket, m: Value) -> bool {
    send(socket, Message::Text(Utf8Bytes::from(m.to_string()))).await
}

/// The next message as JSON (null for a ping's answer), `None` once the socket is closed.
async fn hear(socket: &mut WebSocket) -> Option<Value> {
    match socket.recv().await? {
        Ok(Message::Text(t)) => Some(serde_json::from_str(&t).unwrap_or(Value::Null)),
        Ok(Message::Close(_)) | Err(_) => None,
        Ok(_) => Some(Value::Null),
    }
}

/// Waits for the right PIN. Each try counts before it is checked, so trying many at once gains
/// nothing; five wrong ones block the address for a minute.
async fn sign_in(s: &Arc<Shared>, socket: &mut WebSocket, ip: IpAddr) -> bool {
    loop {
        let Some(m) = hear(socket).await else { return false };
        if m["t"] != "login" {
            continue;
        }
        let blocked = {
            let mut fails = lock(&s.fails);
            let f = fails.entry(ip).or_default();
            if f.until.is_some_and(|t| Instant::now() < t) {
                true
            } else {
                f.n += 1;
                if f.n >= MAX_FAILS {
                    *f = Fail { n: 0, until: Some(Instant::now() + BLOCK) };
                }
                false
            }
        };
        if blocked {
            say(socket, json!({ "t": "auth", "ok": false, "error": "Too many attempts — wait a minute" })).await;
            continue;
        }
        let pin = m["pin"].as_str().unwrap_or_default().to_string();
        let check = s.cfg.check.clone();
        if tokio::task::spawn_blocking(move || check(&pin)).await.unwrap_or(false) {
            lock(&s.fails).remove(&ip);
            return true;
        }
        say(socket, json!({ "t": "auth", "ok": false, "error": "Wrong PIN" })).await;
    }
}

async fn serve(s: Arc<Shared>, mut socket: WebSocket, ip: IpAddr) {
    let mut stopped = s.stop.subscribe();
    let signed_in = tokio::select! {
        ok = tokio::time::timeout(AUTH_TIME, sign_in(&s, &mut socket, ip)) => ok.unwrap_or(false),
        _ = stopped.wait_for(|x| *x) => false,
    };
    if !signed_in {
        return;
    }
    let id = {
        let mut seq = lock(&s.seq);
        *seq += 1;
        *seq
    };
    let room = {
        let mut viewers = lock(&s.viewers);
        viewers.len() < MAX_VIEWERS && viewers.insert(id)
    };
    if !room {
        say(&mut socket, json!({ "t": "auth", "ok": false, "error": "Too many devices are connected" })).await;
        return;
    }
    let mut viewer = Viewer::new(format!("c{id}"));
    let mut tick = tokio::time::interval(SYNC_EVERY);
    let (mut heard, mut pinging) = (Instant::now(), Instant::now());
    let mut pictures = s.hub.pictures();
    pictures.mark_changed();
    // A picture is on its way to the page; sending more would only queue up old ones.
    let mut sending = false;
    let mut open = say(&mut socket, json!({ "t": "auth", "ok": true, "id": viewer.id, "host": true })).await;
    while open {
        let out = tokio::select! {
            m = hear(&mut socket) => {
                let Some(m) = m else { break };
                heard = Instant::now();
                if m["t"] == "seen" {
                    sending = false;
                } else {
                    viewer.receive(&s.hub, &m);
                }
                continue;
            }
            _ = tick.tick() => viewer.sync(&s.hub, &s.cfg).into_iter().map(|m| Message::Text(m.to_string().into())).collect(),
            // Not before the page knows to show it: a still picture it drops is never sent again.
            Ok(()) = pictures.changed(), if !sending && viewer.look.is_some_and(|l| l.live) => {
                let picture = pictures.borrow_and_update().clone();
                sending = picture.is_some();
                picture.map(|p| Message::Binary(p.to_vec().into())).into_iter().collect::<Vec<_>>()
            }
            _ = stopped.wait_for(|x| *x) => break,
        };
        if heard.elapsed() >= SILENT {
            break;
        }
        if pinging.elapsed() >= PING_EVERY {
            pinging = Instant::now();
            open = send(&mut socket, Message::Ping(Vec::new().into())).await;
        }
        for m in out {
            open = open && send(&mut socket, m).await;
        }
    }
    // Lines the device was in the middle of stay, as if the pen had lifted.
    for stroke in viewer.open.values() {
        s.hub.draw(|show| show.remote_end(*stroke));
    }
    lock(&s.viewers).remove(&id);
}

/// One stroke as this viewer knows it.
struct Known {
    name: String,
    sent: usize,
    open: bool,
}

#[derive(Clone, Copy, PartialEq)]
struct Look {
    area: Rect,
    color: Rgba,
    live: bool,
    hidden: bool,
}

/// Whether anything but a plain color is under the drawing on air.
pub fn has_picture(show: &Show) -> bool {
    show.scene(&show.program).is_some_and(|scene| {
        scene.layers.iter().any(|l| l.visible && !matches!(l.kind, LayerKind::Ink | LayerKind::Background(Background::Blank { .. })))
    })
}

fn look(show: &Show) -> Look {
    let color = show
        .scene(&show.program)
        .and_then(|scene| {
            scene.layers.iter().find_map(|l| match &l.kind {
                LayerKind::Background(Background::Blank { color }) => Some(*color),
                _ => None,
            })
        })
        .unwrap_or(Rgba::BLACK);
    Look { area: show.area_rect(), color, live: has_picture(show), hidden: show.ink.hidden }
}

fn background(look: Look) -> Value {
    // The pictures are already cut to the drawing area, so the page stretches them to fit it.
    let (mode, fit) = if look.live { ("live", "fill") } else { ("blank", "contain") };
    json!({ "mode": mode, "color": look.color.to_hex(), "fit": fit, "crop": "center" })
}

/// Points as the page takes them: flat pairs, 0 to 1 across the drawing area.
fn flat(points: &[Point], area: Rect) -> Vec<f32> {
    let r4 = |v: f32| (v * 1e4).round() / 1e4;
    points.iter().flat_map(|p| [r4((p.x - area.x) / area.w), r4((p.y - area.y) / area.h)]).collect()
}

fn start_message(name: &str, stroke: &Stroke, area: Rect) -> Value {
    json!({
        "t": "ss", "id": name, "c": stroke.color.to_hex(), "w": stroke.width / area.w, "a": stroke.alpha,
        "cap": if stroke.round { "round" } else { "butt" }, "g": stroke.glow / area.w, "e": u8::from(stroke.erase),
        "p": flat(&stroke.points, area),
    })
}

struct Viewer {
    id: String,
    known: HashMap<u64, Known>,
    /// The page's name for each line it is drawing now.
    open: HashMap<String, u64>,
    look: Option<Look>,
    page: Option<Page>,
}

impl Viewer {
    fn new(id: String) -> Self {
        Viewer { id, known: HashMap::new(), open: HashMap::new(), look: None, page: None }
    }

    /// What the page must be told to match the show.
    fn sync(&mut self, hub: &Hub, cfg: &RemoteConfig) -> Vec<Value> {
        let show = hub.show();
        let now = look(&show);
        let page = lock(&cfg.page).clone();
        let mut out = Vec::new();
        // A device that has its state is told only what changed about the page.
        if let Some(old) = self.page.replace(page.clone())
            && old != page
        {
            let mut web = page.web();
            web["t"] = json!("web");
            out.push(web);
            out.push(json!({ "t": "notesSide", "side": page.notes_side }));
        }
        let finished = show.ink.strokes.iter().map(|s| (s, false));
        let drawing = show.ink.remote.iter().chain(show.ink.live.iter()).map(|s| (s, true));
        let strokes = finished.chain(drawing);

        if self.look.is_none_or(|old| old.area != now.area) {
            // The first time, and when the drawing area moves: send everything.
            self.known.clear();
            let list: Vec<Value> = strokes
                .map(|(s, open)| {
                    let name = self.name_of(s.id);
                    let mut m = start_message(&name, s, now.area);
                    m["open"] = json!(u8::from(open));
                    self.known.insert(s.id, Known { name, sent: s.points.len(), open });
                    m
                })
                .collect();
            out.push(json!({
                "t": "state", "view": { "w": now.area.w, "h": now.area.h }, "bg": background(now), "hidden": now.hidden,
                "notesSide": page.notes_side, "web": page.web(), "strokes": list,
            }));
            self.look = Some(now);
            return out;
        }

        let mut seen = HashSet::new();
        let mut added = Vec::new();
        for (s, open) in strokes {
            seen.insert(s.id);
            match self.known.get_mut(&s.id) {
                Some(k) => {
                    if s.points.len() > k.sent {
                        added.push(json!({ "t": "sp", "id": k.name, "p": flat(&s.points[k.sent..], now.area) }));
                        k.sent = s.points.len();
                    }
                    if k.open && !open {
                        added.push(json!({ "t": "se", "id": k.name }));
                        k.open = false;
                    }
                }
                None => {
                    let name = self.name_of(s.id);
                    added.push(start_message(&name, s, now.area));
                    if !open {
                        added.push(json!({ "t": "se", "id": name }));
                    }
                    self.known.insert(s.id, Known { name, sent: s.points.len(), open });
                }
            }
        }
        let gone: Vec<u64> = self.known.keys().filter(|id| !seen.contains(id)).copied().collect();
        if !gone.is_empty() && seen.is_empty() {
            self.known.clear();
            out.push(json!({ "t": "clear" }));
        } else {
            for id in gone {
                if let Some(k) = self.known.remove(&id) {
                    // The page only undoes finished lines.
                    if k.open {
                        out.push(json!({ "t": "se", "id": k.name }));
                    }
                    out.push(json!({ "t": "undo", "id": k.name }));
                }
            }
        }
        out.append(&mut added);

        let old = self.look.replace(now).unwrap_or(now);
        if old.color != now.color || old.live != now.live {
            let mut m = background(now);
            m["t"] = json!("bg");
            out.push(m);
        }
        if old.hidden != now.hidden {
            out.push(json!({ "t": "hidden", "v": now.hidden }));
        }
        out
    }

    /// The name the page has for a stroke: its own for lines it drew.
    fn name_of(&self, stroke: u64) -> String {
        self.open.iter().find(|(_, id)| **id == stroke).map_or_else(|| format!("h{stroke}"), |(name, _)| name.clone())
    }

    /// Takes one message from the page. Everything in it is untrusted.
    fn receive(&mut self, hub: &Hub, m: &Value) {
        let name = m["id"].as_str().filter(|n| n.len() <= 40 && n.strip_prefix(&self.id).is_some_and(|r| r.starts_with('.')));
        match (m["t"].as_str(), name) {
            (Some("ss"), Some(name)) if !self.open.contains_key(name) && self.open.len() < 8 => {
                let number = |key: &str, max: f64| m[key].as_f64().filter(|v| (0.0..=max).contains(v)).map(|v| v as f32);
                let (Some(color), Some(width), Some(alpha)) =
                    (m["c"].as_str().and_then(Rgba::from_hex), number("w", 0.25), number("a", 1.0))
                else {
                    return;
                };
                let cap = m["cap"].as_str();
                if !matches!(cap, Some("round" | "butt")) {
                    return;
                }
                let area = hub.show().area_rect();
                let points = points_in(&m["p"], area);
                if points.is_empty() {
                    return;
                }
                let glow = number("g", 0.1).unwrap_or(0.0);
                let stroke = Stroke {
                    id: 0,
                    color,
                    width: width * area.w,
                    alpha,
                    round: cap == Some("round"),
                    glow: glow * area.w,
                    erase: m["e"] == 1,
                    points,
                };
                let sent = stroke.points.len();
                let id = hub.draw(|show| show.remote_begin(stroke));
                self.open.insert(name.to_string(), id);
                // The page has drawn it already, so it is not sent back.
                self.known.insert(id, Known { name: name.to_string(), sent, open: true });
            }
            (Some("sp"), Some(name)) => {
                let Some(&id) = self.open.get(name) else { return };
                let mut show = hub.show();
                let points = points_in(&m["p"], show.area_rect());
                let total = show.remote_points(id, points);
                drop(show);
                if let (Some(total), Some(k)) = (total, self.known.get_mut(&id)) {
                    k.sent = total;
                }
            }
            (Some("se"), Some(name)) => {
                if let Some(id) = self.open.remove(name) {
                    hub.draw(|show| show.remote_end(id));
                    if let Some(k) = self.known.get_mut(&id) {
                        k.open = false;
                    }
                }
            }
            (Some("cmd"), _) => {
                let command = match m["c"].as_str() {
                    Some("clear") => Command::InkClear {},
                    Some("undo") => Command::InkUndo {},
                    Some("redo") => Command::InkRedo {},
                    Some("hide") => Command::InkHide {},
                    Some("show") => Command::InkShow {},
                    _ => return,
                };
                let _ = hub.apply(command);
            }
            _ => {}
        }
    }
}

fn points_in(value: &Value, area: Rect) -> Vec<Point> {
    let Some(flat) = value.as_array().filter(|a| a.len() % 2 == 0) else { return Vec::new() };
    let coord = |v: &Value| v.as_f64().filter(|v| (-0.5..=1.5).contains(v)).map(|v| v as f32);
    flat.as_chunks::<2>()
        .0
        .iter()
        .filter_map(|p| Some(Point::new(area.x + coord(&p[0])? * area.w, area.y + coord(&p[1])? * area.h)))
        .collect()
}
