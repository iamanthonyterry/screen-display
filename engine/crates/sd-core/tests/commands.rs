use sd_core::layer::{Background, LayerKind, Rect};
use sd_core::protocol;
use sd_core::show::ViewMode;
use sd_core::{Applied, Command, CommandError, Layer, Scene, Show};
use serde_json::{Value, json};

fn cmd(v: Value) -> Command {
    serde_json::from_value(v).expect("command parses")
}

fn run(show: &mut Show, v: Value) -> Result<Applied, CommandError> {
    show.apply(cmd(v))
}

#[test]
fn pens_follow_protocol_1() {
    let mut s = Show::new();
    assert_eq!(run(&mut s, json!({"c": "pen.set", "pen": 2})), Ok(Applied::Changed));
    assert_eq!(run(&mut s, json!({"c": "pen.set", "pen": 2})), Ok(Applied::Already));
    assert_eq!(run(&mut s, json!({"c": "pen.set", "name": "Blue brush"})), Ok(Applied::Changed));
    assert_eq!(s.pen, 5);
    assert!(run(&mut s, json!({"c": "pen.set", "pen": 9})).is_err());
    run(&mut s, json!({"c": "pen.prev"})).unwrap();
    assert_eq!(s.pen, 4);
    run(&mut s, json!({"c": "pen.set", "pen": 0})).unwrap();
    run(&mut s, json!({"c": "pen.prev"})).unwrap();
    assert_eq!(s.pen, 8, "prev wraps to the eraser");
    run(&mut s, json!({"c": "pen.color", "color": "#123456"})).unwrap();
    assert_eq!(s.pen, 7);
    assert_eq!(s.custom_color.to_hex(), "#123456");
    assert!(run(&mut s, json!({"c": "pen.size", "size": 4})).is_err());
}

fn draw_line(s: &mut Show) {
    run(s, json!({"c": "ink.begin", "x": 100, "y": 100})).unwrap();
    run(s, json!({"c": "ink.points", "points": [{"x": 200, "y": 120}, {"x": 300, "y": 160, "p": 0.5}]})).unwrap();
    run(s, json!({"c": "ink.end"})).unwrap();
}

#[test]
fn drawing_undo_redo_clear() {
    let mut s = Show::new();
    draw_line(&mut s);
    draw_line(&mut s);
    assert_eq!(s.ink.strokes.len(), 2);
    assert_eq!(s.ink.strokes[0].points.len(), 3);
    run(&mut s, json!({"c": "ink.undo"})).unwrap();
    assert_eq!(s.ink.strokes.len(), 1);
    run(&mut s, json!({"c": "ink.redo"})).unwrap();
    assert_eq!(s.ink.strokes.len(), 2);
    run(&mut s, json!({"c": "ink.undo"})).unwrap();
    draw_line(&mut s);
    assert_eq!(run(&mut s, json!({"c": "ink.redo"})), Ok(Applied::Already), "a new stroke drops redo");
    assert_eq!(run(&mut s, json!({"c": "ink.clear"})), Ok(Applied::Changed));
    assert_eq!(run(&mut s, json!({"c": "ink.clear"})), Ok(Applied::Already));
    assert!(run(&mut s, json!({"c": "ink.begin", "x": 1e9, "y": 0})).is_err());
    assert_eq!(run(&mut s, json!({"c": "ink.toggle"})), Ok(Applied::Changed));
    assert!(s.ink.hidden);
    assert_eq!(run(&mut s, json!({"c": "ink.hide"})), Ok(Applied::Already));
}

#[test]
fn stroke_keeps_the_pen_it_was_drawn_with() {
    let mut s = Show::new();
    run(&mut s, json!({"c": "pen.set", "pen": 1})).unwrap();
    draw_line(&mut s);
    run(&mut s, json!({"c": "pen.set", "pen": 0})).unwrap();
    let st = &s.ink.strokes[0];
    assert_eq!(st.width, 30.0);
    assert_eq!(st.alpha, 0.4);
    assert!(!st.round);
}

#[test]
fn area_moves_the_drawing_area_in_every_scene() {
    let mut s = Show::new();
    run(&mut s, json!({"c": "area.set", "width": "half", "side": "right"})).unwrap();
    let ink = s.scenes[0].layers.iter().find(|l| l.is_ink()).unwrap();
    assert_eq!(ink.rect, Rect::new(960.0, 0.0, 960.0, 1080.0));
}

#[test]
fn background_blank_and_image() {
    let mut s = Show::new();
    assert_eq!(run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#0000ff"})), Ok(Applied::Changed));
    assert!(run(&mut s, json!({"c": "background.set", "mode": "camera"})).is_err(), "no camera source yet");
    assert!(run(&mut s, json!({"c": "background.set", "mode": "image", "file": "../etc/passwd.png"})).is_err());
    run(&mut s, json!({"c": "background.set", "mode": "image", "file": "slide1.png", "fit": "cover"})).unwrap();
    let st = protocol::canvas_status(&s);
    assert_eq!(st["background"]["mode"], "image");
    assert_eq!(st["background"]["fit"], "cover");
}

fn scene_b() -> Scene {
    Scene {
        id: "b".into(),
        name: "Second".into(),
        layers: vec![
            Layer::new("bg", "Background", LayerKind::Background(Background::Blank { color: sd_core::Rgba::WHITE }), Rect::FULL),
            Layer::new("ink", "Drawing", LayerKind::Ink, Rect::FULL),
        ],
    }
}

#[test]
fn preview_program_and_live_edit_toggle() {
    let mut s = Show::new();
    s.apply(Command::SceneAdd { scene: scene_b() }).unwrap();
    // Live/Edit: one canvas, nothing to take
    run(&mut s, json!({"c": "scene.preview", "id": "b"})).unwrap();
    assert_eq!(run(&mut s, json!({"c": "take.cut"})), Ok(Applied::Already));

    run(&mut s, json!({"c": "view.set", "mode": "previewProgram"})).unwrap();
    assert_eq!(s.view, ViewMode::PreviewProgram);
    run(&mut s, json!({"c": "scene.preview", "id": "b"})).unwrap();
    assert_eq!(s.edit_target(), "b");
    run(&mut s, json!({"c": "take.fade", "ms": 400})).unwrap();
    assert_eq!(s.program, "b");
    assert_eq!(s.preview, "scene1", "the old scene is ready on Preview");
    assert!(s.take.is_some());
    s.tick(200);
    assert!((s.take.as_ref().unwrap().progress() - 0.5).abs() < 1e-6);
    s.tick(200);
    assert!(s.take.is_none());

    run(&mut s, json!({"c": "view.set", "mode": "liveEdit"})).unwrap();
    assert_eq!(s.preview, s.program);
}

#[test]
fn layers_add_move_lock_remove() {
    let mut s = Show::new();
    let join = json!({"c": "layer.add", "layer": {"id": "join", "name": "Join code", "type": "beamJoin", "rect": {"x": 1500, "y": 700, "w": 360, "h": 360}}});
    assert_eq!(run(&mut s, join.clone()), Ok(Applied::Changed));
    assert!(run(&mut s, join).is_err(), "ids are unique in a scene");
    run(&mut s, json!({"c": "layer.move", "id": "join", "index": 1})).unwrap();
    assert_eq!(s.scenes[0].layers[1].id, "join");
    run(&mut s, json!({"c": "layer.update", "id": "join", "locked": true})).unwrap();
    assert_eq!(
        run(&mut s, json!({"c": "layer.update", "id": "join", "rect": {"x": 0, "y": 0, "w": 100, "h": 100}})),
        Err(CommandError::Locked)
    );
    assert_eq!(run(&mut s, json!({"c": "layer.update", "id": "join", "visible": false})), Ok(Applied::Changed));
    assert_eq!(run(&mut s, json!({"c": "layer.remove", "id": "join"})), Err(CommandError::Locked));
    run(&mut s, json!({"c": "layer.update", "id": "join", "locked": false})).unwrap();
    run(&mut s, json!({"c": "layer.remove", "id": "join"})).unwrap();
    assert!(s.scenes[0].layer("join").is_none());
}

#[test]
fn protocol_results_match_pr_14() {
    let mut s = Show::new();
    let r = protocol::handle(&mut s, r#"{"t":"cmd","id":7,"c":"pen.set","pen":3}"#).unwrap();
    assert_eq!(r, json!({"t": "result", "id": "7", "ok": true}));
    let r = protocol::handle(&mut s, r#"{"t":"cmd","id":8,"c":"pen.set","pen":3}"#).unwrap();
    assert_eq!(r, json!({"t": "result", "id": "8", "ok": true, "already": true}));
    let r = protocol::handle(&mut s, r#"{"t":"cmd","id":9,"c":"canvas.open"}"#).unwrap();
    assert_eq!(r["already"], true);
    let r = protocol::handle(&mut s, r#"{"t":"cmd","id":"x","c":"nope"}"#).unwrap();
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], "Unknown command");
    assert!(protocol::handle(&mut s, r#"{"t":"ping"}"#).is_none());
    let st = protocol::canvas_status(&s);
    assert_eq!(st["pen"]["name"], "Neon cyan");
    assert_eq!(st["pens"].as_array().unwrap().len(), 9);
    assert_eq!(st["area"], json!({"width": "full", "side": "left"}));
}

#[test]
fn show_round_trips_and_repairs() {
    let mut s = Show::new();
    draw_line(&mut s);
    let text = serde_json::to_string(&s).unwrap();
    let back: Show = serde_json::from_str(&text).unwrap();
    assert_eq!(back.ink.strokes, s.ink.strokes);
    let mut broken = back.clone();
    broken.program = "gone".into();
    broken.size = 99.0;
    let fixed = broken.repaired();
    assert_eq!(fixed.program, "scene1");
    assert_eq!(fixed.size, 3.0);
}

#[test]
fn strokes_get_unique_ids() {
    let mut s = Show::new();
    draw_line(&mut s);
    draw_line(&mut s);
    let ids: Vec<u64> = s.ink.strokes.iter().map(|st| st.id).collect();
    assert_eq!(ids, vec![1, 2]);
    let mut loaded: Show = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
    loaded.ink.strokes[1].id = 0;
    let loaded = loaded.repaired();
    assert_ne!(loaded.ink.strokes[1].id, 0);
    assert_ne!(loaded.ink.strokes[1].id, loaded.ink.strokes[0].id);
}

#[test]
fn protocol_commands_not_in_2_0_yet_say_so() {
    let mut s = Show::new();
    let r = protocol::handle(&mut s, r#"{"t":"cmd","id":1,"c":"beam.start","bpm":120}"#).unwrap();
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], "beam.start is not available in 2.0 yet");
}

#[test]
fn protocol_events_follow_changes() {
    let mut s = Show::new();
    draw_line(&mut s);
    let before = protocol::EventState::of(&s);
    run(&mut s, json!({"c": "ink.clear"})).unwrap();
    run(&mut s, json!({"c": "ink.hide"})).unwrap();
    run(&mut s, json!({"c": "pen.next"})).unwrap();
    let names: Vec<&str> = protocol::events(&before, &protocol::EventState::of(&s)).into_iter().map(|(n, _)| n).collect();
    assert_eq!(names, vec!["ink.cleared", "ink.hidden", "pen.changed"]);
    let st = protocol::status(&s, &protocol::AppInfo { name: "Screen Display".into(), ..Default::default() }, json!([]));
    assert_eq!(st["protocol"], 1);
    assert_eq!(st["canvas"]["hidden"], true);
}

#[test]
fn live_sources_feed_backgrounds_and_layers() {
    let mut s = Show::new();
    run(
        &mut s,
        json!({"c": "source.add", "source": {"id": "cam1", "name": "Stage camera", "kind": "camera", "device": "FaceTime HD Camera"}}),
    )
    .unwrap();
    run(
        &mut s,
        json!({"c": "source.add", "source": {"id": "ndi1", "name": "ProPresenter", "kind": "ndi", "source": "MEDIA (ProPresenter)"}}),
    )
    .unwrap();
    assert!(run(&mut s, json!({"c": "source.add", "source": {"id": "cam1", "name": "x", "kind": "testPattern"}})).is_err());
    // protocol 1's camera background picks the camera
    run(&mut s, json!({"c": "background.set", "mode": "camera", "fit": "cover"})).unwrap();
    let st = protocol::canvas_status(&s);
    assert_eq!(st["background"]["mode"], "camera");
    assert_eq!(st["background"]["camera"], "FaceTime HD Camera");
    assert_eq!(s.sources_in("scene1"), vec!["cam1"]);
    // NDI picture in picture
    run(&mut s, json!({"c": "layer.add", "layer": {"id": "pip", "name": "Slides", "type": "live", "source": "ndi1", "rect": {"x": 1200, "y": 60, "w": 640, "h": 360}}})).unwrap();
    assert_eq!(s.sources_in("scene1"), vec!["cam1", "ndi1"]);
    assert!(run(&mut s, json!({"c": "layer.add", "layer": {"id": "bad", "name": "x", "type": "live", "source": "nope", "rect": {"x": 0, "y": 0, "w": 100, "h": 100}}})).is_err());
    run(&mut s, json!({"c": "background.set", "mode": "live", "source": "ndi1"})).unwrap();
    assert_eq!(protocol::canvas_status(&s)["background"]["mode"], "live");
    run(&mut s, json!({"c": "source.remove", "id": "ndi1"})).unwrap();
    assert!(s.source("ndi1").is_none());
}

#[test]
fn drawing_on_a_hidden_surface_shows_it() {
    let mut s = Show::default();
    run(&mut s, json!({"c": "ink.hide"})).unwrap();
    draw_line(&mut s);
    assert!(!s.ink.hidden);
}

#[test]
fn black_and_logo_cover_the_outputs_and_are_never_loaded_on() {
    let mut show = Show::new();
    let run = |show: &mut Show, v: serde_json::Value| show.apply(serde_json::from_value(v).unwrap());
    assert!(run(&mut show, serde_json::json!({"c": "blank.set", "mode": "logo"})).is_err());
    assert!(run(&mut show, serde_json::json!({"c": "logo.set", "file": "../x.png"})).is_err());
    run(&mut show, serde_json::json!({"c": "logo.set", "file": "img-1.png"})).unwrap();
    run(&mut show, serde_json::json!({"c": "blank.set", "mode": "logo"})).unwrap();
    let saved = serde_json::to_string(&show).unwrap();
    let back: Show = serde_json::from_str(&saved).unwrap();
    assert_eq!((back.blank, back.logo.as_str()), (sd_core::Blank::Off, "img-1.png"));
    // Taking the logo away while it is up leaves black, not the scene.
    run(&mut show, serde_json::json!({"c": "logo.set", "file": ""})).unwrap();
    assert_eq!(show.blank, sd_core::Blank::Black);
}
