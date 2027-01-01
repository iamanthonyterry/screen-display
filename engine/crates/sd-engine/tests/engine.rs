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
    // A busy CI runner can be slow to report it.
    for _ in 0..200 {
        if !engine.stats().error.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(engine.stats().error.starts_with("gone.png"), "{}", engine.stats().error);
    // Fit and Keep are sent on their own, and the error goes once nothing names the picture.
    engine.command(r#"{"c":"background.set","fit":"crop"}"#).unwrap();
    engine.command(r#"{"c":"background.set","crop":"left"}"#).unwrap();
    engine.command(r##"{"c":"background.set","mode":"blank","color":"#102030"}"##).unwrap();
    for _ in 0..200 {
        if engine.stats().error.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(engine.stats().error, "");
    // Moving a picture layer back under the drawing and forward again.
    engine.command(r#"{"c":"layer.move","id":"pAB12CD34","index":1}"#).unwrap();
    engine.command(r#"{"c":"layer.move","id":"pAB12CD34","index":2}"#).unwrap();
    engine.stop().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_new_port_moves_the_web_remote_and_bad_settings_are_ignored() {
    let free = || std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let answers = |port| std::net::TcpStream::connect(("127.0.0.1", port)).is_ok();
    let dir = std::env::temp_dir().join(format!("sd-engine-port-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let engine = sd_engine::Engine::start(dir.clone()).unwrap();
    let mut options = engine.options();
    let (old, new) = (free(), free());
    options.port = old;
    engine.set_options(options.clone());
    engine.remote_set_on(true);
    assert!(answers(old));
    options.port = new;
    options.web_pens = Vec::new();
    options.notes_side = "nowhere".into();
    engine.set_options(options);
    assert!(answers(new) && !answers(old));
    let now = engine.options();
    assert_eq!((now.web_pens.len(), now.notes_side.as_str()), (9, "right"));
    engine.stop().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ndi_names_are_cleaned_and_kept() {
    let dir = std::env::temp_dir().join(format!("sd-engine-ndi-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let engine = sd_engine::Engine::start(dir.clone()).unwrap();
    let mut options = engine.options();
    (options.ndi_name, options.ndi_clean) = ("  Main\nHall ".into(), true);
    engine.set_options(options);
    engine.stop().unwrap();
    drop(engine);
    let again = sd_engine::Engine::start(dir.clone()).unwrap().options();
    assert_eq!((again.ndi_name.as_str(), again.ndi_clean), ("MainHall", true));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_saved_show_opens_again_and_a_file_naming_a_path_is_refused() {
    let dir = std::env::temp_dir().join(format!("sd-saved-{}", std::process::id()));
    let engine = sd_engine::Engine::start(dir.join("data")).expect("engine starts");
    let file = dir.join("sunday.json");
    let path = file.to_str().unwrap();
    engine.command(r#"{"c":"scene.new","id":"welcome","name":"Welcome"}"#).unwrap();
    for command in [
        r#"{"c":"source.add","source":{"id":"v1","name":"Loop","kind":"video","file":"loop.mp4"}}"#,
        r#"{"c":"layer.add","layer":{"id":"live","name":"Loop","type":"live","source":"v1","rect":{"x":0,"y":0,"w":640,"h":360}}}"#,
        r#"{"c":"layer.add","layer":{"id":"pic","name":"Pic","type":"image","file":"pic.png","rect":{"x":0,"y":0,"w":640,"h":360}}}"#,
        r#"{"c":"layer.add","layer":{"id":"words","name":"Words","type":"text","text":"Welcome","rect":{"x":0,"y":0,"w":640,"h":360}}}"#,
        r#"{"c":"cue.add","id":"q1","name":"One","scene":"welcome","ms":0}"#,
        r#"{"c":"cue.go"}"#,
    ] {
        engine.command(command).unwrap();
    }
    // Saved before there was a logo: opening it keeps the one chosen since.
    engine.save_show_as(path).unwrap();
    engine.command(r#"{"c":"logo.set","file":"logo.png"}"#).unwrap();
    engine.command(r#"{"c":"scene.new","id":"extra","name":"Extra"}"#).unwrap();
    engine.command(r#"{"c":"blank.set","mode":"black"}"#).unwrap();
    engine.open_show(path).unwrap();
    let show = engine.show();
    assert!(show.scene("welcome").is_some() && show.scene("extra").is_none());
    assert_eq!(show.blank, sd_core::Blank::Black, "covered outputs stay covered");
    assert_eq!((show.logo.as_str(), show.cues.len(), show.cue.as_str()), ("logo.png", 1, ""));
    assert!(show.source("v1").is_some());
    assert_eq!(show.scenes.iter().flat_map(|s| &s.layers).filter(|l| ["live", "pic", "words"].contains(&l.id.as_str())).count(), 3);

    let text = std::fs::read_to_string(&file).unwrap();
    assert!(text.contains(r#""file": "loop.mp4""#));
    std::fs::write(&file, text.replace("loop.mp4", "../../loop.mp4")).unwrap();
    assert!(engine.open_show(path).is_err());
    std::fs::write(&file, "{}").unwrap();
    assert!(engine.open_show(path).is_err());
    assert!(engine.show().scene("welcome").is_some(), "a refused file changes nothing");
    engine.stop().unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
