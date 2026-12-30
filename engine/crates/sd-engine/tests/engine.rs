use std::time::Duration;

#[test]
fn draws_takes_commands_and_saves() {
    let dir = std::env::temp_dir().join(format!("sd-engine-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let engine = sd_engine::Engine::start(dir.clone()).unwrap();
    engine.command(r#"{"c":"pen.set","pen":4}"#).unwrap();
    assert!(engine.command(r#"{"c":"pen.set","pen":99}"#).is_err());
    assert!(engine.command("nonsense").is_err());
    // A software GPU on a CI runner can take seconds to draw its first frames.
    for _ in 0..200 {
        if engine.stats().frames > 5 {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(engine.stats().frames > 5);
    engine.stop().unwrap();
    assert_eq!(sd_store::load(&dir).unwrap().1.pen, 4);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn reads_the_pictures_the_show_names() {
    let dir = std::env::temp_dir().join(format!("sd-engine-pictures-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join(sd_engine::IMAGES)).unwrap();
    image::RgbaImage::new(4, 4).save(dir.join(sd_engine::IMAGES).join("here.png")).unwrap();
    let engine = sd_engine::Engine::start(dir.clone()).unwrap();
    engine.command(r#"{"c":"background.set","mode":"image","file":"here.png"}"#).unwrap();
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(engine.stats().error, "");
    // The shape the Mac app sends for a picture layer.
    engine
        .command(r#"{"c":"layer.add","layer":{"id":"pAB12CD34","name":"Logo","type":"image","file":"here.png","rect":{"x":480,"y":270,"w":960,"h":540}}}"#)
        .unwrap();
    assert!(format!("{:?}", engine.show()).contains("pAB12CD34"));
    engine.command(r#"{"c":"background.set","mode":"image","file":"gone.png"}"#).unwrap();
    std::thread::sleep(Duration::from_millis(400));
    assert!(engine.stats().error.starts_with("gone.png"), "{}", engine.stats().error);
    // Fit and Keep are sent on their own, and the error goes once nothing names the picture.
    engine.command(r#"{"c":"background.set","fit":"crop"}"#).unwrap();
    engine.command(r#"{"c":"background.set","crop":"left"}"#).unwrap();
    engine.command(r##"{"c":"background.set","mode":"blank","color":"#102030"}"##).unwrap();
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(engine.stats().error, "");
    // Moving a picture layer back under the drawing and forward again.
    engine.command(r#"{"c":"layer.move","id":"pAB12CD34","index":1}"#).unwrap();
    engine.command(r#"{"c":"layer.move","id":"pAB12CD34","index":2}"#).unwrap();
    engine.stop().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}
