use std::time::Duration;

#[test]
fn draws_takes_commands_and_saves() {
    let dir = std::env::temp_dir().join(format!("sd-engine-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let engine = sd_engine::Engine::start(dir.clone()).unwrap();
    engine.command(r#"{"c":"pen.set","pen":4}"#).unwrap();
    assert!(engine.command(r#"{"c":"pen.set","pen":99}"#).is_err());
    assert!(engine.command("nonsense").is_err());
    std::thread::sleep(Duration::from_millis(500));
    assert!(engine.stats().frames > 5);
    engine.stop().unwrap();
    assert_eq!(sd_store::load(&dir).unwrap().1.pen, 4);
    std::fs::remove_dir_all(dir).unwrap();
}
