//! The control connection against a real socket, checked message by message against protocol 1.

use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use sd_core::Show;
use sd_core::protocol::AppInfo;
use sd_net::{ControlConfig, ControlServer, Hub, key};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

const KEY: &str = "ABCD-EFGH-JKMN";

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn server() -> (ControlServer, Hub) {
    let hub = Hub::new(Show::new());
    let info = AppInfo {
        app: "screen-display".into(),
        name: "Screen Display".into(),
        version: "2.0.0-dev".into(),
        platform: "test".into(),
        computer: "Test Mac".into(),
    };
    let cfg = ControlConfig { port: 0, bind: IpAddr::V4(Ipv4Addr::LOCALHOST), bonjour: false, ..ControlConfig::new(KEY, info) };
    (ControlServer::start(cfg, hub.clone()).await.expect("server starts"), hub)
}

async fn connect(s: &ControlServer, origin: Option<&str>) -> Ws {
    let mut req = format!("ws://{}/control", s.addr()).into_client_request().unwrap();
    if let Some(o) = origin {
        req.headers_mut().insert("Origin", o.parse().unwrap());
    }
    tokio_tungstenite::connect_async(req).await.expect("connects").0
}

async fn next(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("a message in time").expect("open").expect("ok");
        match m {
            Message::Text(t) => return serde_json::from_str(&t).unwrap(),
            Message::Close(f) => return json!({ "closed": f.map(|f| u16::from(f.code)) }),
            _ => continue,
        }
    }
}

/// Reads until a message of type `t`, skipping status and events.
async fn until(ws: &mut Ws, t: &str) -> Value {
    loop {
        let m = next(ws).await;
        if m["t"] == t || m.get("closed").is_some() {
            return m;
        }
    }
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::Text(v.to_string().into())).await.unwrap();
}

async fn pair(s: &ControlServer, k: &str) -> (Ws, Value) {
    let mut ws = connect(s, None).await;
    let hello = next(&mut ws).await;
    assert_eq!(hello["t"], "hello");
    assert_eq!(hello["protocol"], 1);
    let nonce = hello["nonce"].as_str().unwrap().to_string();
    send(&mut ws, json!({ "t": "auth", "client": "Canopy", "name": "Test Mac", "proof": key::proof(k, &nonce) })).await;
    let auth = next(&mut ws).await;
    (ws, auth)
}

#[tokio::test]
async fn info_answers_without_pairing() {
    let (s, _) = server().await;
    let mut tcp = tokio::net::TcpStream::connect(s.addr()).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tcp.write_all(b"GET /info HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await.unwrap();
    let mut body = String::new();
    tcp.read_to_string(&mut body).await.unwrap();
    assert!(body.starts_with("HTTP/1.1 200"));
    assert!(body.contains(r#""protocol":1"#) && body.contains(r#""name":"Screen Display""#), "{body}");
    s.stop().await;
}

#[tokio::test]
async fn pairs_then_gets_status_results_and_events() {
    let (s, hub) = server().await;
    let (mut ws, auth) = pair(&s, "abcd efgh jkmn").await;
    assert_eq!(auth, json!({ "t": "auth", "ok": true }));
    let st = until(&mut ws, "status").await;
    assert_eq!(st["status"]["protocol"], 1);
    assert_eq!(st["status"]["canvas"]["pen"]["index"], 0);

    send(&mut ws, json!({ "t": "cmd", "id": 1, "c": "pen.set", "pen": 3 })).await;
    let r = until(&mut ws, "result").await;
    assert_eq!(r, json!({ "t": "result", "id": "1", "ok": true }));
    send(&mut ws, json!({ "t": "cmd", "id": "two", "c": "pen.set", "pen": 3 })).await;
    assert_eq!(until(&mut ws, "result").await["already"], true);
    send(&mut ws, json!({ "t": "cmd", "id": 3, "c": "beam.open" })).await;
    let r = until(&mut ws, "result").await;
    assert_eq!(r["ok"], false);

    // a change from another input reaches Canopy as an event and a status
    hub.apply(sd_core::Command::InkHide {}).unwrap();
    let ev = until(&mut ws, "event").await;
    assert_eq!(ev["name"], "ink.hidden");
    let st = until(&mut ws, "status").await;
    assert_eq!(st["status"]["canvas"]["hidden"], true);

    send(&mut ws, json!({ "t": "ping" })).await;
    assert_eq!(until(&mut ws, "pong").await, json!({ "t": "pong" }));
    assert_eq!(s.clients().len(), 1);
    assert_eq!(s.clients()[0].app, "Canopy");
    s.stop().await;
}

#[tokio::test]
async fn wrong_key_closes_and_five_block_the_address() {
    let (s, _) = server().await;
    for _ in 0..5 {
        let (mut ws, auth) = pair(&s, "ABCD-EFGH-JKMP").await;
        assert_eq!(auth["ok"], false);
        assert_eq!(auth["error"], "Wrong pairing key");
        assert_eq!(next(&mut ws).await["closed"], 4001);
    }
    // blocked now, even with the right key
    let (mut ws, auth) = pair(&s, KEY).await;
    assert_eq!(auth["error"], "Too many wrong keys. Wait a minute.");
    assert_eq!(next(&mut ws).await["closed"], 4002);
    s.stop().await;
}

#[tokio::test]
async fn browsers_are_refused() {
    let (s, _) = server().await;
    let mut ws = connect(&s, Some("http://evil.example")).await;
    assert_eq!(next(&mut ws).await["closed"], 4003);
    s.stop().await;
}

#[tokio::test]
async fn a_new_key_drops_every_connection() {
    let (s, _) = server().await;
    let (mut ws, _) = pair(&s, KEY).await;
    until(&mut ws, "status").await;
    s.set_key("WXYZ-2345-6789").unwrap();
    assert_eq!(until(&mut ws, "never").await["closed"], 4001);
    let (_ws, auth) = pair(&s, "WXYZ23456789").await;
    assert_eq!(auth["ok"], true);
    s.stop().await;
}

#[tokio::test]
async fn preview_is_sent_only_to_clients_that_ask() {
    let (s, _) = server().await;
    let (mut ws, _) = pair(&s, KEY).await;
    until(&mut ws, "status").await;
    send(&mut ws, json!({ "t": "cmd", "id": 1, "c": "preview.start", "fps": 5, "width": 320 })).await;
    assert_eq!(until(&mut ws, "result").await["ok"], true);
    assert_eq!(s.preview_wanted(), Some((5, 320)));
    s.send_preview(b"jpegbytes", 320, 180);
    let p = until(&mut ws, "preview").await;
    assert_eq!(p["jpeg"], "anBlZ2J5dGVz");
    assert_eq!(p["w"], 320);
    send(&mut ws, json!({ "t": "cmd", "id": 2, "c": "preview.stop" })).await;
    until(&mut ws, "result").await;
    assert_eq!(s.preview_wanted(), None);
    let _ = CloseCode::Normal;
    s.stop().await;
}

#[tokio::test]
async fn the_apps_report_is_in_the_status_and_requests_reach_it() {
    let (s, _) = server().await;
    let report = |open: bool| {
        json!({ "output": { "target": "window", "wanted": "", "displays": [], "available": { "ndi": true } },
                "beam": { "available": true, "open": open }, "remote": { "on": false, "viewers": 0 } })
    };
    s.report(report(false));
    let (mut ws, _) = pair(&s, KEY).await;
    assert_eq!(until(&mut ws, "status").await["status"]["beam"]["open"], false);
    // Two commands sent together: the second is judged after the first is in effect.
    send(&mut ws, json!({ "t": "cmd", "id": 1, "c": "beam.open" })).await;
    send(&mut ws, json!({ "t": "cmd", "id": 2, "c": "beam.start" })).await;
    let taken = async |s: &ControlServer| loop {
        let got = s.take_requests();
        if !got.is_empty() {
            break got;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(taken(&s).await, [json!({ "c": "beam.open" })]);
    s.report(report(true));
    assert_eq!(until(&mut ws, "result").await["ok"], true);
    assert_eq!(taken(&s).await[0]["c"], "beam.start");
    s.report(report(true));
    assert_eq!(until(&mut ws, "result").await["ok"], true);
    // Asked for, but the app couldn't: the reason comes back.
    send(&mut ws, json!({ "t": "cmd", "id": 3, "c": "beam.close" })).await;
    taken(&s).await;
    let mut stuck = report(true);
    stuck["beam"]["reason"] = json!("Port 8443 is in use");
    s.report(stuck);
    assert_eq!(until(&mut ws, "result").await["error"], "Port 8443 is in use");
    s.report(report(false));
    // Still not something 2.0 does.
    send(&mut ws, json!({ "t": "cmd", "id": 2, "c": "notes.clear" })).await;
    assert_eq!(until(&mut ws, "result").await["error"], "notes.clear is not available in 2.0 yet");
    s.report(report(true));
    assert_eq!(until(&mut ws, "event").await["name"], "beam.opened");
    assert_eq!(until(&mut ws, "status").await["status"]["beam"]["open"], true);
    s.stop().await;
}
