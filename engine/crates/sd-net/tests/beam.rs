//! What a phone sees: joining, the light show, and coming back with the same number.

use std::time::Duration;

use sd_net::beam::{BeamConfig, BeamServer, Look};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn certificate() -> (String, String) {
    let dir = std::env::temp_dir().join(format!("sd-beam-test-{}-{:?}", std::process::id(), std::thread::current().id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ok = std::process::Command::new("openssl")
        .args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", "k", "-out", "c"])
        .current_dir(&dir)
        .output()
        .unwrap();
    assert!(ok.status.success());
    let read = |f| std::fs::read_to_string(dir.join(f)).unwrap();
    let pair = (read("c"), read("k"));
    let _ = std::fs::remove_dir_all(dir);
    pair
}

async fn server() -> BeamServer {
    let (cert, key) = certificate();
    BeamServer::start(BeamConfig { http_port: 0, https_port: 0, ca: cert.clone(), cert, key }).await.unwrap()
}

/// Reads from `stream` until what has arrived holds `want`.
async fn until(stream: &mut TcpStream, seen: &mut String, want: &str) {
    let mut buf = [0; 4096];
    while !seen.contains(want) {
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)).await.expect(want).unwrap();
        assert!(n > 0, "closed before {want}");
        seen.push_str(&String::from_utf8_lossy(&buf[..n]));
    }
}

async fn open(port: u16, id: &str) -> (TcpStream, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("GET /api/events?id={id} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
    let mut seen = String::new();
    until(&mut s, &mut seen, r#""action":"mode""#).await;
    (s, seen)
}

async fn online(server: &BeamServer, want: usize) {
    for _ in 0..200 {
        if server.phones().iter().filter(|p| p.online).count() == want {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never {want} phones online");
}

#[tokio::test]
async fn phones_join_follow_the_show_and_keep_their_number() {
    let server = server().await;
    let mut phones = Vec::new();
    for i in 0..30 {
        phones.push(open(server.http_port, &format!("phone{i}")).await);
    }
    online(&server, 30).await;
    // Video is off, so no phone sends its camera.
    assert!(phones[0].1.contains(r#""action":"video","on":false"#));

    assert_eq!(server.start_show(120.0, 4.0, 1), 30);
    for (s, seen) in &mut phones {
        until(s, seen, r#""action":"schedule""#).await;
    }
    assert!(phones[0].1.contains(r#""beats":[0,500,1000,1500,2000,2500,3000,3500,4000]"#));
    server.set_look(Look { color: "plaid".into(), pattern: "rolling".into(), screen_only: true });
    assert_eq!(server.look(), Look { color: "white".into(), pattern: "rolling".into(), screen_only: true });

    // A new color alone must not make phones redo their light mode.
    let (s, seen) = &mut phones[0];
    until(s, seen, r#""action":"lightMode","mode":"screen""#).await;
    until(s, seen, r#""pattern":"rolling""#).await;
    seen.clear();
    server.set_look(Look { color: "red".into(), pattern: "rolling".into(), screen_only: true });
    until(s, seen, r#""color":"red""#).await;
    assert!(!seen.contains("lightMode") && !seen.contains(r#""action":"pattern""#));

    let before = server.phones()[4].clone();
    drop(phones.remove(4));
    online(&server, 29).await;
    let _back = open(server.http_port, "phone4").await;
    online(&server, 30).await;
    assert_eq!(server.phones()[4], before);

    // Stopping must not wait for phones that are still connected.
    tokio::time::timeout(Duration::from_secs(5), server.stop()).await.unwrap();
}

#[tokio::test]
async fn a_port_in_use_is_refused() {
    let first = server().await;
    let (cert, key) = certificate();
    let again = BeamServer::start(BeamConfig { http_port: first.http_port, https_port: 0, ca: cert.clone(), cert, key }).await;
    assert_eq!(again.err().unwrap().kind(), std::io::ErrorKind::AddrInUse);
    first.stop().await;
}
