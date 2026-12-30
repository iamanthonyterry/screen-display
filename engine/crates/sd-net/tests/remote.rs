use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use sd_core::Command;
use sd_core::Show;
use sd_net::{Hub, Page, RemoteConfig, RemoteServer};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn send(ws: &mut Socket, m: Value) {
    ws.send(Message::text(m.to_string())).await.unwrap();
}

/// The next message of this type.
async fn next(ws: &mut Socket, t: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let m = ws.next().await.expect("open").unwrap();
            if !m.is_text() {
                continue;
            }
            let m: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            if m["t"] == t {
                return m;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no {t}"))
}

/// The next picture.
async fn picture(ws: &mut Socket) -> Vec<u8> {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let m = ws.next().await.expect("open").unwrap();
            if m.is_binary() {
                return m.into_data().to_vec();
            }
        }
    })
    .await
    .expect("no picture")
}

async fn connect(port: u16, pin: &str) -> (Socket, Value) {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/")).await.unwrap();
    send(&mut ws, json!({ "t": "login", "pin": pin })).await;
    let auth = next(&mut ws, "auth").await;
    (ws, auth)
}

#[tokio::test]
async fn signs_in_draws_and_follows_the_show() {
    let hub = Hub::new(Show::default());
    let cfg = RemoteConfig {
        port: 0,
        check: Arc::new(|p| p == "246810"),
        page: Arc::new(Mutex::new(Page { pens: None, tools: None, notes_side: "right".into() })),
    };
    let server = RemoteServer::start(cfg, hub.clone()).await.unwrap();
    let port = server.port();

    let (mut ws, auth) = connect(port, "246810").await;
    assert_eq!(auth["ok"], true);
    let id = auth["id"].as_str().unwrap().to_string();
    assert_eq!(next(&mut ws, "state").await["strokes"], json!([]));
    let (mut other, _) = connect(port, "246810").await;
    next(&mut other, "state").await;

    let mine = format!("{id}.1");
    send(&mut ws, json!({ "t": "ss", "id": mine, "c": "#ff3b30", "w": 0.003, "a": 1, "cap": "round", "p": [0.5, 0.5] })).await;
    send(&mut ws, json!({ "t": "sp", "id": mine, "p": [0.75, 0.5] })).await;
    send(&mut ws, json!({ "t": "se", "id": mine })).await;
    // Another device sees the line.
    assert_eq!(next(&mut other, "ss").await["c"], "#ff3b30");
    next(&mut other, "se").await;
    let point = hub.show().ink.strokes[0].points[1];
    assert_eq!((point.x, point.y), (1440.0, 540.0));
    // Another device's name can't be used, and nonsense is dropped.
    send(&mut ws, json!({ "t": "ss", "id": "c99.1", "c": "#ff3b30", "w": 0.003, "a": 1, "cap": "round", "p": [0.5, 0.5] })).await;
    send(&mut ws, json!({ "t": "ss", "id": format!("{id}.2"), "c": "red", "w": 9, "a": 1, "cap": "x", "p": [0.5] })).await;
    // A line drawn on the computer arrives, and undo names the page's own line for the page.
    hub.apply(Command::InkBegin { x: 0.0, y: 0.0, p: 1.0 }).unwrap();
    hub.apply(Command::InkEnd {}).unwrap();
    next(&mut ws, "ss").await;
    next(&mut ws, "se").await;
    assert_eq!(hub.show().ink.strokes.len(), 2);
    hub.apply(Command::InkUndo {}).unwrap();
    next(&mut ws, "undo").await;
    send(&mut ws, json!({ "t": "cmd", "c": "undo" })).await;
    // The last line going empties the page.
    next(&mut ws, "clear").await;
    // Redo from the page brings the line back to it, and it can be undone again.
    send(&mut ws, json!({ "t": "cmd", "c": "redo" })).await;
    next(&mut ws, "ss").await;
    send(&mut ws, json!({ "t": "cmd", "c": "undo" })).await;
    next(&mut ws, "clear").await;
    send(&mut ws, json!({ "t": "cmd", "c": "hide" })).await;
    assert_eq!(next(&mut ws, "hidden").await["v"], true);

    // A new background color and drawing area reach the page; its lines then land in the area.
    let cmd = |v: Value| hub.apply(serde_json::from_value(v).unwrap()).unwrap();
    cmd(json!({ "c": "background.set", "color": "#112233" }));
    assert_eq!(next(&mut ws, "bg").await["color"], "#112233");
    cmd(json!({ "c": "area.set", "width": "half", "side": "right" }));
    assert_eq!(next(&mut ws, "state").await["view"]["w"], 960.0);
    send(&mut ws, json!({ "t": "ss", "id": format!("{id}.3"), "c": "#ff3b30", "w": 0.01, "a": 1, "cap": "round", "p": [0.5, 0.5] })).await;
    send(&mut ws, json!({ "t": "se", "id": format!("{id}.3") })).await;
    send(&mut ws, json!({ "t": "cmd", "c": "show" })).await;
    next(&mut other, "state").await;
    while hub.show().ink.strokes.is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let stroke = hub.show().ink.strokes[0].clone();
    assert!(stroke.points[0].x == 1440.0 && (stroke.width - 9.6).abs() < 0.01);
    send(&mut ws, json!({ "t": "cmd", "c": "clear" })).await;
    next(&mut ws, "clear").await;

    // A picture goes out, and no other until the page has answered for it.
    cmd(json!({ "c": "background.set", "mode": "image", "file": "a.png" }));
    assert_eq!(next(&mut ws, "bg").await["mode"], "live");
    hub.put_picture(Some(vec![1].into()));
    assert_eq!(picture(&mut ws).await, [1]);
    hub.put_picture(Some(vec![2].into()));
    hub.put_picture(Some(vec![3].into()));
    cmd(json!({ "c": "ink.hide" }));
    assert_eq!(next(&mut ws, "hidden").await["v"], true);
    send(&mut ws, json!({ "t": "seen" })).await;
    assert_eq!(picture(&mut ws).await, [3]);

    // A device joining while a still picture is up hears what to show before the picture comes.
    for _ in 0..20 {
        let (mut late, auth) = connect(port, "246810").await;
        assert_eq!(auth["ok"], true);
        let first = late.next().await.unwrap().unwrap();
        assert!(first.is_text() && first.to_text().unwrap().contains(r#""t":"state""#));
        assert_eq!(picture(&mut late).await, [3]);
    }

    for _ in 0..5 {
        assert_eq!(connect(port, "000000").await.1["ok"], false);
    }
    assert!(connect(port, "246810").await.1["error"].as_str().unwrap().starts_with("Too many"));
    server.stop().await;
}
