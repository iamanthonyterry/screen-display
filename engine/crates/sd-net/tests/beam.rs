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
    server_with(Default::default()).await
}

async fn server_with(quiz: sd_net::beam::QuizScreen) -> BeamServer {
    let (cert, key) = certificate();
    BeamServer::start(BeamConfig {
        ip: std::net::Ipv4Addr::LOCALHOST,
        http_port: 0,
        https_port: 0,
        ca: cert.clone(),
        cert,
        key,
        domain: None,
        quiz,
    })
    .await
    .unwrap()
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
async fn a_held_light_reaches_only_its_phone_and_survives_a_rejoin() {
    let server = server().await;
    let (mut a, mut seen_a) = open(server.http_port, "a").await;
    let (b, _) = open(server.http_port, "b").await;
    online(&server, 2).await;
    server.set_light(Some("a"), true);
    until(&mut a, &mut seen_a, r#""action":"light","on":true"#).await;
    assert_eq!(server.phones().iter().map(|p| p.light).collect::<Vec<_>>(), [true, false]);
    server.sharpen(&["a".into()]);
    until(&mut a, &mut seen_a, r#""quality":"high""#).await;

    drop(a);
    online(&server, 1).await;
    let (mut a, mut again) = open(server.http_port, "a").await;
    until(&mut a, &mut again, r#""quality":"high""#).await;
    assert!(again.contains(r#""action":"light","on":true"#));

    server.set_light(None, false);
    assert!(server.phones().iter().all(|p| !p.light));
    drop(b);
    server.stop().await;
}

#[tokio::test]
async fn a_port_in_use_is_refused() {
    let first = server().await;
    let (cert, key) = certificate();
    let again = BeamServer::start(BeamConfig {
        ip: std::net::Ipv4Addr::LOCALHOST,
        http_port: first.http_port,
        https_port: 0,
        ca: cert.clone(),
        cert,
        key,
        domain: None,
        quiz: Default::default(),
    })
    .await;
    assert_eq!(again.err().unwrap().kind(), std::io::ErrorKind::AddrInUse);
    first.stop().await;
}

async fn post(port: u16, path: &str, body: &str) -> String {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    s.write_all((head + body).as_bytes()).await.unwrap();
    let mut seen = String::new();
    until(&mut s, &mut seen, "}").await;
    seen
}

#[tokio::test]
async fn an_asked_phone_sends_its_camera() {
    use str0m::media::{Direction, MediaKind, MediaTime};
    use str0m::net::{Protocol, Receive};
    use str0m::{Candidate, Event, Input, Output, RtcConfig};

    let server = server().await;
    let (mut events, mut seen) = open(server.http_port, "cam").await;
    online(&server, 1).await;

    let now = std::time::Instant::now();
    let mut phone = RtcConfig::new()
        .clear_codecs()
        .enable_h264(true)
        .set_crypto_provider(std::sync::Arc::new(str0m::crypto::from_feature_flags()))
        .build(now);
    let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let local = socket.local_addr().unwrap();
    phone.add_local_candidate(Candidate::host(local, "udp").unwrap());
    let mut change = phone.sdp_api();
    let mid = change.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
    let (offer, pending) = change.apply().unwrap();
    let body =
        serde_json::json!({ "id": "cam", "kind": "offer", "offerId": "7", "sdp": { "type": "offer", "sdp": offer.to_sdp_string() } })
            .to_string();

    // Nobody asked yet, so nothing is answered.
    assert!(post(server.http_port, "/api/signal", &body).await.contains(r#"{"ok":false}"#));
    server.want_video(&["cam".into()]);
    until(&mut events, &mut seen, r#""action":"video","on":true"#).await;
    assert!(post(server.http_port, "/api/signal", &body).await.contains(r#"{"ok":true}"#));
    until(&mut events, &mut seen, r#""offerId":"7""#).await;
    until(&mut events, &mut seen, "\"type\":\"answer\"}").await;
    let data = seen.split("event: answer\ndata: ").nth(1).unwrap().split('\n').next().unwrap();
    let answer: serde_json::Value = serde_json::from_str(data).unwrap();
    let answer = str0m::change::SdpAnswer::from_sdp_string(answer["sdp"]["sdp"].as_str().unwrap()).unwrap();
    phone.sdp_api().accept_answer(pending, answer).unwrap();

    // Parameter sets and a whole picture, as a camera sends them.
    let picture: &[u8] =
        &[0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0x8c, 0x8d, 0x40, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84, 0, 0x10];
    let mut buf = vec![0; 2000];
    let (mut sent, start) = (0u64, std::time::Instant::now());
    let got = loop {
        assert!(start.elapsed() < Duration::from_secs(8), "no picture arrived");
        let timeout = loop {
            match phone.poll_output().unwrap() {
                Output::Timeout(t) => break t,
                Output::Transmit(t) => {
                    let _ = socket.send_to(&t.contents, t.destination).await;
                }
                Output::Event(Event::Connected) => sent = 1,
                Output::Event(_) => {}
            }
        };
        if let Some(got) = server.take_video().into_iter().next() {
            break got;
        }
        if sent > 0 {
            let writer = phone.writer(mid).unwrap();
            let pt = writer.payload_params().next().unwrap().pt();
            writer.write(pt, std::time::Instant::now(), MediaTime::from_90khz(sent * 6000), picture).unwrap();
            sent += 1;
            while let Output::Transmit(t) = phone.poll_output().unwrap() {
                let _ = socket.send_to(&t.contents, t.destination).await;
            }
        }
        let wait = timeout.min(std::time::Instant::now() + Duration::from_millis(30));
        tokio::select! {
            r = socket.recv_from(&mut buf) => {
                let (n, source) = r.unwrap();
                let contents = buf[..n].try_into().unwrap();
                phone.handle_input(Input::Receive(std::time::Instant::now(), Receive { proto: Protocol::Udp, source, destination: local, contents })).unwrap();
            }
            _ = tokio::time::sleep_until(wait.into()) => phone.handle_input(Input::Timeout(std::time::Instant::now())).unwrap(),
        }
    };
    assert_eq!(got.id, "cam");
    assert!(got.keyframe && got.data.starts_with(&[0, 0, 0, 1]));

    // The phone's video stops but its page stays: the link ends and it is asked for a new one.
    assert!(server.phones()[0].video);
    let gone = std::time::Instant::now();
    let mut chunk = [0; 4096];
    while !seen.contains(r#""action":"reoffer""#) {
        assert!(gone.elapsed() < Duration::from_secs(20), "never asked again");
        server.want_video(&["cam".into()]);
        if let Ok(n) = tokio::time::timeout(Duration::from_millis(500), events.read(&mut chunk)).await {
            seen.push_str(&String::from_utf8_lossy(&chunk[..n.unwrap()]));
        }
    }
    assert!(!server.phones()[0].video);

    // No longer wanted: told so, and nothing more is kept.
    server.want_video(&[]);
    until(&mut events, &mut seen, r#""action":"video","on":false"#).await;
}

#[tokio::test]
async fn with_a_domain_plain_visits_go_to_the_name_and_there_is_nothing_to_install() {
    let (cert, key) = certificate();
    let ip = std::net::Ipv4Addr::LOCALHOST;
    let domain = Some("beam.example.org".to_string());
    let server =
        BeamServer::start(BeamConfig { ip, http_port: 0, https_port: 0, ca: String::new(), cert, key, domain, quiz: Default::default() })
            .await
            .unwrap();
    for path in ["/", "/join", "/install", "/setup.html"] {
        let head = get(server.http_port, path).await;
        assert!(head.starts_with("HTTP/1.1 307"), "{path}: {head}");
        assert!(head.contains(&format!("https://beam.example.org:{}/join", server.https_port)), "{head}");
    }
    assert!(get(server.http_port, "/ca.crt").await.starts_with("HTTP/1.1 404"));
    server.stop().await;
}

async fn get(port: u16, path: &str) -> String {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut all = String::new();
    s.read_to_string(&mut all).await.unwrap();
    all
}

async fn shows(screen: &sd_net::beam::QuizScreen, players: usize) {
    for _ in 0..600 {
        let view = screen.lock().unwrap().clone();
        if view.players == players && view.board.len() == players {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the screen never showed {players} players");
}

#[tokio::test]
async fn phones_play_a_quiz() {
    use sd_core::quiz::Question;
    let screen = sd_net::beam::QuizScreen::default();
    let server = server_with(screen.clone()).await;
    let (mut a, mut seen_a) = open(server.http_port, "a").await;
    let (_b, _) = open(server.http_port, "b").await;
    online(&server, 2).await;
    let question = Question { text: "2+2?".into(), answers: vec!["3".into(), "4".into()], correct: 1, seconds: 60 };
    server.quiz_start(vec![question], 0).unwrap();
    until(&mut a, &mut seen_a, r#""phase":"lobby""#).await;
    // The screen hears of phones that join or leave in the lobby, and forgets the ones that left.
    let (c, _) = open(server.http_port, "c").await;
    shows(&screen, 3).await;
    drop(c);
    shows(&screen, 2).await;
    let named = post(server.http_port, "/api/quiz/name", r#"{"id":"a","name":"  Ada   L "}"#).await;
    assert!(named.contains(r#""name":"Ada L""#), "{named}");
    assert!(post(server.http_port, "/api/quiz/name", r#"{"id":"b","name":"ada l"}"#).await.contains(r#""ok":false"#));

    server.quiz_next();
    until(&mut a, &mut seen_a, r#""phase":"question""#).await;
    let asked = seen_a.split(r#""question":{"id":"#).nth(1).unwrap().split(',').next().unwrap().to_string();
    // The right answer stays on the laptop while the question is open.
    assert!(!seen_a.contains(r#""correct":1"#));
    let right = post(server.http_port, "/api/quiz/answer", &format!(r#"{{"id":"a","questionId":{asked},"option":1}}"#)).await;
    assert!(right.contains(r#""ok":true"#), "{right}");
    assert!(
        post(server.http_port, "/api/quiz/answer", &format!(r#"{{"id":"stranger","questionId":{asked},"option":1}}"#))
            .await
            .starts_with("HTTP/1.1 400")
    );
    // The last answer in closes the question without waiting for the clock.
    post(server.http_port, "/api/quiz/answer", &format!(r#"{{"id":"b","questionId":{asked},"option":0}}"#)).await;
    until(&mut a, &mut seen_a, r#""phase":"revealed""#).await;
    let view = server.quiz_view();
    assert_eq!((view.counts.clone(), view.board[0].name.as_str()), (vec![1, 1], "Ada L"));
    assert!(view.board[0].score > 900 && view.board[1].score == 0);
    server.quiz_end();
    until(&mut a, &mut seen_a, r#""mode":"show""#).await;
    server.stop().await;
}

/// The team a phone is told it is on.
async fn team(stream: &mut TcpStream, seen: &mut String) -> String {
    until(stream, seen, r#""team":{"index":"#).await;
    let rest = seen.split(r#""team":{"index":"#).nth(1).unwrap();
    rest.split(',').next().unwrap().to_string()
}

#[tokio::test]
async fn a_team_game_deals_phones_and_averages_their_scores() {
    use sd_core::quiz::{Question, TEAMS};
    let server = server_with(Default::default()).await;
    let (mut a, mut seen_a) = open(server.http_port, "a").await;
    let (mut b, mut seen_b) = open(server.http_port, "b").await;
    online(&server, 2).await;
    let question = Question { text: "2+2?".into(), answers: vec!["3".into(), "4".into()], correct: 1, seconds: 60 };
    server.quiz_start(vec![question.clone()], 2).unwrap();
    let (first, second) = (team(&mut a, &mut seen_a).await, team(&mut b, &mut seen_b).await);
    assert_ne!(first, second);
    // A late joiner is dealt in, and a reconnect keeps its team.
    let (mut c, mut seen_c) = open(server.http_port, "c").await;
    let third = team(&mut c, &mut seen_c).await;
    drop(c);
    online(&server, 2).await;
    let (mut c, mut seen_c) = open(server.http_port, "c").await;
    assert_eq!(team(&mut c, &mut seen_c).await, third);
    online(&server, 3).await;

    server.quiz_next();
    until(&mut a, &mut seen_a, r#""phase":"question""#).await;
    let asked = seen_a.split(r#""question":{"id":"#).nth(1).unwrap().split(',').next().unwrap().to_string();
    // Only "a" is right, so its team of two (with "c") or of one scores by average.
    for (id, option) in [("a", 1), ("b", 0), ("c", 0)] {
        post(server.http_port, "/api/quiz/answer", &format!(r#"{{"id":"{id}","questionId":{asked},"option":{option}}}"#)).await;
    }
    server.quiz_next();
    let view = server.quiz_view();
    let winners = TEAMS[first.parse::<usize>().unwrap()];
    assert_eq!((view.teams, view.board.len(), view.board[0].name.as_str()), (2, 2, winners));
    let sharers = if third == first { 2 } else { 1 };
    assert!(view.board[0].score > 900 / sharers && view.board[0].score <= 1000 / sharers, "{view:?}");
    assert_eq!(view.board[1].score, 0);

    // More teams than players leaves empty ones at 0.
    server.quiz_start(vec![question], 5).unwrap();
    server.quiz_next();
    assert_eq!(server.quiz_view().board.len(), 5);
    server.stop().await;
}
