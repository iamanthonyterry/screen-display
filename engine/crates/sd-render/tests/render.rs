//! Pictures drawn on whatever GPU the machine has (a software Vulkan on CI), checked pixel by pixel.

use std::sync::{Arc, OnceLock};

use sd_core::layer::{Background, LayerKind, Rect};
use sd_core::{Command, Layer, Point, Rgba, Scene, Show};
use sd_render::{Compositor, Gpu, PixelFormat};
use serde_json::json;

const W: u32 = 480;
const H: u32 = 270;

/// One GPU device shared by every test. Tests run on parallel threads, and creating and tearing
/// down a device per test at the same time can crash the software Vulkan driver CI uses
/// (lavapipe), which took the whole test run down with SIGSEGV on PR 18. The live app also uses
/// one device for everything.
fn gpu() -> Option<Arc<Gpu>> {
    static GPU: OnceLock<Option<Arc<Gpu>>> = OnceLock::new();
    GPU.get_or_init(|| match Gpu::headless() {
        Ok(g) => Some(g),
        Err(e) => {
            eprintln!("skipping: {e}");
            None
        }
    })
    .clone()
}

fn run(show: &mut Show, v: serde_json::Value) {
    show.apply(serde_json::from_value::<Command>(v).unwrap()).unwrap();
}

fn draw(show: &mut Show, pts: &[(f32, f32)]) {
    run(show, json!({"c": "ink.begin", "x": pts[0].0, "y": pts[0].1}));
    let rest: Vec<Point> = pts[1..].iter().map(|&(x, y)| Point::new(x, y)).collect();
    show.apply(Command::InkPoints { points: rest }).unwrap();
    run(show, json!({"c": "ink.end"}));
}

struct Pic(Vec<u8>);

impl Pic {
    /// The pixel at a point given in frame pixels (1920 by 1080).
    fn at(&self, x: f32, y: f32) -> [u8; 4] {
        let px = ((x / 1920.0) * W as f32) as usize;
        let py = ((y / 1080.0) * H as f32) as usize;
        let o = (py * W as usize + px) * 4;
        self.0[o..o + 4].try_into().unwrap()
    }
}

fn shot(c: &mut Compositor, show: &Show, clean: bool) -> Pic {
    let mut out = c.output(PixelFormat::Rgba);
    c.render(show, &mut out, clean);
    Pic(out.read_now(c.gpu()).expect("a frame"))
}

fn near(a: [u8; 4], b: [u8; 4], tol: i32) -> bool {
    a.iter().zip(b).all(|(x, y)| (*x as i32 - y as i32).abs() <= tol)
}

#[test]
fn blank_background() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#0000ff"}));
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(10.0, 10.0), [0, 0, 255, 255]);
    assert_eq!(p.at(1900.0, 1070.0), [0, 0, 255, 255]);
}

#[test]
fn ink_draws_and_the_clean_feed_leaves_it_out() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "pen.size", "size": 3}));
    draw(&mut s, &[(100.0, 540.0), (900.0, 540.0), (1800.0, 540.0)]);
    let p = shot(&mut c, &s, false);
    assert!(near(p.at(960.0, 540.0), [255, 59, 48, 255], 2), "red marker: {:?}", p.at(960.0, 540.0));
    assert_eq!(p.at(960.0, 200.0), [0, 0, 0, 255]);
    let clean = shot(&mut c, &s, true);
    assert_eq!(clean.at(960.0, 540.0), [0, 0, 0, 255]);
    run(&mut s, json!({"c": "ink.hide"}));
    assert_eq!(shot(&mut c, &s, false).at(960.0, 540.0), [0, 0, 0, 255]);
}

#[test]
fn see_through_pen_does_not_darken_where_it_crosses_itself() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#ffffff"}));
    run(&mut s, json!({"c": "pen.set", "name": "Highlighter"}));
    // a loop that crosses itself at (960, 540)
    draw(&mut s, &[(600.0, 540.0), (1320.0, 540.0), (1320.0, 300.0), (960.0, 300.0), (960.0, 800.0)]);
    let p = shot(&mut c, &s, false);
    let crossing = p.at(960.0, 540.0);
    let single = p.at(700.0, 540.0);
    assert!(near(crossing, single, 2), "crossing {crossing:?} vs single {single:?}");
    assert!(single[2] < 200, "the highlighter shows on white: {single:?}");
}

#[test]
fn eraser_cuts_the_ink_and_undo_brings_it_back() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "pen.set", "pen": 2}));
    run(&mut s, json!({"c": "pen.size", "size": 3}));
    draw(&mut s, &[(100.0, 540.0), (1800.0, 540.0)]);
    run(&mut s, json!({"c": "pen.eraser"}));
    draw(&mut s, &[(960.0, 300.0), (960.0, 800.0)]);
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(960.0, 540.0), [0, 0, 0, 255], "erased");
    assert!(p.at(400.0, 540.0)[0] > 200, "chalk is still there away from the eraser");
    run(&mut s, json!({"c": "ink.undo"}));
    assert!(shot(&mut c, &s, false).at(960.0, 540.0)[0] > 200);
}

#[test]
fn drawing_area_limits_where_ink_shows() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "pen.size", "size": 3}));
    draw(&mut s, &[(100.0, 540.0), (1800.0, 540.0)]);
    run(&mut s, json!({"c": "area.set", "width": "half", "side": "right"}));
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(400.0, 540.0), [0, 0, 0, 255]);
    assert!(p.at(1400.0, 540.0)[0] > 200);
}

#[test]
fn fade_blends_two_scenes() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    s.apply(Command::SceneAdd {
        scene: Scene {
            id: "white".into(),
            name: "White".into(),
            layers: vec![Layer::new("bg", "Background", LayerKind::Background(Background::Blank { color: Rgba::WHITE }), Rect::FULL)],
        },
    })
    .unwrap();
    run(&mut s, json!({"c": "view.set", "mode": "previewProgram"}));
    run(&mut s, json!({"c": "scene.preview", "id": "white"}));
    run(&mut s, json!({"c": "take.fade", "ms": 1000}));
    s.tick(500);
    let mid = shot(&mut c, &s, false).at(960.0, 540.0);
    assert!(near(mid, [128, 128, 128, 255], 3), "half way: {mid:?}");
    s.tick(600);
    assert_eq!(shot(&mut c, &s, false).at(960.0, 540.0), [255, 255, 255, 255]);
}

#[test]
fn image_background_fits() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let img = image::RgbaImage::from_pixel(100, 100, image::Rgba([0, 255, 0, 255]));
    assert!(c.load_image("slide.png", &img));
    let mut s = Show::new();
    run(&mut s, json!({"c": "background.set", "mode": "image", "file": "slide.png", "fit": "contain"}));
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(960.0, 540.0), [0, 255, 0, 255]);
    assert_eq!(p.at(100.0, 540.0), [0, 0, 0, 255], "letterboxed at the sides");
    run(&mut s, json!({"c": "background.set", "fit": "cover"}));
    assert_eq!(shot(&mut c, &s, false).at(100.0, 540.0), [0, 255, 0, 255]);
}

#[test]
fn join_code_draws_a_qr_code() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    c.set_join_url("https://beam.example.org/join/ABCD");
    let mut s = Show::new();
    run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#3366ff"}));
    run(
        &mut s,
        json!({"c": "layer.add", "layer": {"id": "join", "name": "Join", "type": "beamJoin", "rect": {"x": 1200, "y": 300, "w": 600, "h": 600}}}),
    );
    let p = shot(&mut c, &s, false);
    let (mut dark, mut light) = (0, 0);
    for y in (330..870).step_by(4) {
        for x in (1230..1770).step_by(4) {
            match p.at(x as f32, y as f32) {
                [0, 0, 0, 255] => dark += 1,
                [255, 255, 255, 255] => light += 1,
                other => panic!("only black and white inside the code, got {other:?}"),
            }
        }
    }
    assert!(dark > 1000 && light > 1000, "dark {dark}, light {light}");
    assert_eq!(p.at(600.0, 540.0), [51, 102, 255, 255], "background around it");
}

#[test]
fn uyvy_packs_white_and_black() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g.clone(), W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#ffffff"}));
    let mut out = c.output(PixelFormat::Uyvy);
    c.render(&s, &mut out, false);
    let px = out.read_now(&g).unwrap();
    assert_eq!(px.len(), (W * H * 2) as usize);
    assert_eq!(&px[..4], &[128, 235, 128, 235]);
    run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#000000"}));
    c.render(&s, &mut out, false);
    assert_eq!(&out.read_now(&g).unwrap()[..4], &[128, 16, 128, 16]);
}

#[test]
fn live_frames_draw_as_background_and_picture_in_picture() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    let mut s = Show::new();
    run(&mut s, json!({"c": "source.add", "source": {"id": "cam", "name": "Camera", "kind": "camera", "device": "Test"}}));
    run(&mut s, json!({"c": "source.add", "source": {"id": "ndi", "name": "Slides", "kind": "ndi", "source": "X (Slides)"}}));
    run(&mut s, json!({"c": "background.set", "mode": "camera", "fit": "fill"}));
    run(
        &mut s,
        json!({"c": "layer.add", "layer": {"id": "pip", "name": "Slides", "type": "live", "source": "ndi", "fit": "fill", "rect": {"x": 1200, "y": 60, "w": 640, "h": 360}}}),
    );
    // nothing has arrived yet: black, no crash
    assert_eq!(shot(&mut c, &s, false).at(960.0, 540.0), [0, 0, 0, 255]);
    // a blue camera frame, sent as BGRA the way cameras send it
    let cam = sd_core::VideoFrame::new(64, 36, sd_core::PixelLayout::Bgra, 256, [255u8, 0, 0, 255].repeat(64 * 36)).unwrap();
    c.set_live_frame("cam", 1, &cam);
    // a red NDI frame at half transparency, straight alpha
    let ndi = sd_core::VideoFrame::new(32, 18, sd_core::PixelLayout::Rgba, 128, [255u8, 0, 0, 128].repeat(32 * 18)).unwrap();
    c.set_live_frame("ndi", 1, &ndi);
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(960.0, 540.0), [0, 0, 255, 255], "camera fills the background");
    let mix = p.at(1500.0, 200.0);
    assert!(near(mix, [128, 0, 127, 255], 3), "half red over blue: {mix:?}");
}

#[test]
fn black_and_logo_replace_the_scene() {
    let Some(g) = gpu() else { return };
    let mut c = Compositor::new(g, W, H);
    assert!(c.load_image("logo.png", &image::RgbaImage::from_pixel(100, 100, image::Rgba([0, 255, 0, 255]))));
    let mut s = Show::new();
    run(&mut s, json!({"c": "background.set", "mode": "blank", "color": "#0000ff"}));
    draw(&mut s, &[(10.0, 10.0), (200.0, 10.0)]);
    run(&mut s, json!({"c": "blank.set", "mode": "black"}));
    assert_eq!(shot(&mut c, &s, false).at(100.0, 10.0), [0, 0, 0, 255], "the drawing is covered too");
    run(&mut s, json!({"c": "logo.set", "file": "logo.png"}));
    run(&mut s, json!({"c": "blank.set", "mode": "logo"}));
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(960.0, 540.0), [0, 255, 0, 255]);
    assert_eq!(p.at(100.0, 540.0), [0, 0, 0, 255]);
    run(&mut s, json!({"c": "blank.set", "mode": "test"}));
    let p = shot(&mut c, &s, false);
    assert_eq!(p.at(2.0, 540.0), [255, 255, 255, 255], "the border");
    assert!(near(p.at(960.0, 540.0), [0, 191, 0, 255], 2), "the middle bar is green");
    run(&mut s, json!({"c": "blank.set", "mode": "off"}));
    assert_eq!(shot(&mut c, &s, false).at(1900.0, 1070.0), [0, 0, 255, 255]);
}
