//! `sd-cli render <show.json> <out.png>` draws a show's scene on air to a picture.
//! `sd-cli bench` runs the phase 0 speed test: a canvas with a picture, the join code and live
//! drawing, fading between two scenes, out to two outputs read back every frame as for NDI.
//! With `--live` it also draws a camera, an NDI source or a test pattern as picture in picture,
//! and with `--ndi-out` it sends the outputs out as NDI sources.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use sd_core::layer::{Background, Fit, LayerKind, Rect};
use sd_core::{Command, Layer, Point, Scene, Show};
use sd_render::{Compositor, Gpu, PixelFormat};
use serde_json::json;
use tokio::sync::broadcast::error::TryRecvError;

const USAGE: &str = "\
usage:
  sd-cli render <show.json> <out.png> [--size 720|1080|2160] [--images <folder>] [--join-url <url>]
  sd-cli bench [--size 720|1080|2160] [--seconds 30] [--fps 30] [--outputs 1|2] [--format uyvy|rgba]
               [--live pattern|camera[:name]|ndi:<source>] [--ndi-out] [--report <file.json>]
  sd-cli cameras        Lists the cameras this computer can see.
  sd-cli ndi-list [--seconds 3]
                        Lists the NDI sources on the network.
  sd-cli serve [--data <folder>] [--port 8791] [--key ABCD-EFGH-JKMN] [--show <show.json>] [--no-bonjour]
               Runs the engine with no window and lets Canopy control it (protocol 1). Settings
               and the show are kept in the data folder, by default its own development folder.";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, rest) = match args.split_first() {
        Some((c, r)) => (c.as_str(), r),
        None => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    let result = match cmd {
        "render" => render(rest),
        "bench" => bench(rest),
        "serve" => serve(rest),
        "cameras" => list_cameras(),
        "ndi-list" => ndi_list(rest),
        _ => Err(USAGE.to_string()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

/// Options that take no value.
const FLAGS: &[&str] = &["no-bonjour", "ndi-out"];

/// `--name value` options, flags and plain arguments.
fn parse(args: &[String]) -> Result<(Vec<String>, HashMap<String, String>), String> {
    let (mut plain, mut opts) = (Vec::new(), HashMap::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if let Some(name) = a.strip_prefix("--") {
            if FLAGS.contains(&name) {
                opts.insert(name.to_string(), String::new());
                continue;
            }
            let v = it.next().ok_or(format!("--{name} needs a value"))?;
            opts.insert(name.to_string(), v.clone());
        } else {
            plain.push(a.clone());
        }
    }
    Ok((plain, opts))
}

fn size(opts: &HashMap<String, String>) -> Result<(u32, u32), String> {
    match opts.get("size").map(String::as_str).unwrap_or("1080") {
        "720" => Ok((1280, 720)),
        "1080" => Ok((1920, 1080)),
        "2160" | "4k" => Ok((3840, 2160)),
        s => Err(format!("unknown size {s}")),
    }
}

fn render(args: &[String]) -> Result<(), String> {
    let (plain, opts) = parse(args)?;
    let [show_path, out_path] = plain.as_slice() else { return Err(USAGE.into()) };
    let text = std::fs::read_to_string(show_path).map_err(|e| format!("{show_path}: {e}"))?;
    let show: Show = serde_json::from_str(&text).map_err(|e| format!("{show_path}: {e}"))?;
    let show = show.repaired();
    let (w, h) = size(&opts)?;
    let gpu = Gpu::headless().map_err(|e| e.to_string())?;
    let mut c = Compositor::new(gpu.clone(), w, h);
    if let Some(dir) = opts.get("images") {
        for entry in std::fs::read_dir(dir).map_err(|e| format!("{dir}: {e}"))?.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Ok(img) = image::open(entry.path()) {
                c.load_image(&name, &img.to_rgba8());
            }
        }
    }
    if let Some(url) = opts.get("join-url") {
        c.set_join_url(url);
    }
    let mut out = c.output(PixelFormat::Rgba);
    c.render(&show, &mut out, false);
    let px = out.read_now(&gpu).ok_or("the picture could not be read back")?;
    image::RgbaImage::from_raw(w, h, px)
        .ok_or("wrong picture size")?
        .save(PathBuf::from(out_path))
        .map_err(|e| format!("{out_path}: {e}"))?;
    println!("Saved {out_path} ({w}x{h}) on {}", gpu.info.name);
    Ok(())
}

/// The speed test's show: a picture background, the join code and the drawing, in two scenes.
fn bench_show() -> Show {
    let mut s = Show::new();
    let ink = Layer::new("ink", "Drawing", LayerKind::Ink, Rect::FULL);
    let picture = Layer::new(
        "bg",
        "Picture",
        LayerKind::Background(Background::Image { file: "bench.png".into(), fit: Fit::Cover, crop: Default::default() }),
        Rect::FULL,
    );
    let small_join =
        Layer::new("join", "Join code", LayerKind::BeamJoin { caption: "Scan to join".into() }, Rect::new(1560.0, 720.0, 320.0, 320.0));
    let big_join =
        Layer::new("join", "Join code", LayerKind::BeamJoin { caption: "Scan to join".into() }, Rect::new(660.0, 240.0, 600.0, 600.0));
    s.scenes[0].layers = vec![picture.clone(), small_join, ink.clone()];
    let mut second = s.scenes[0].layers[0].clone();
    second.opacity = 0.6;
    s.apply(Command::SceneAdd { scene: Scene { id: "join".into(), name: "Join".into(), layers: vec![second, big_join, ink] } }).unwrap();
    s.apply(Command::ViewSet { mode: sd_core::ViewMode::PreviewProgram }).unwrap();
    s
}

fn bench_picture(w: u32, h: u32) -> image::RgbaImage {
    image::RgbaImage::from_fn(w, h, |x, y| {
        let (fx, fy) = (x as f32 / w as f32, y as f32 / h as f32);
        image::Rgba([(40.0 + 120.0 * fx) as u8, (30.0 + 90.0 * fy) as u8, (90.0 + 100.0 * (1.0 - fx)) as u8, 255])
    })
}

fn list_cameras() -> Result<(), String> {
    let list = sd_media::cameras();
    if list.is_empty() {
        println!("No cameras found (cameras work on the Mac and Windows).");
    }
    for c in list {
        println!("{}: {}", c.index, c.name);
    }
    Ok(())
}

fn ndi_list(args: &[String]) -> Result<(), String> {
    let (_, opts) = parse(args)?;
    let secs = opts.get("seconds").map_or(Ok(3.0), |v| v.parse::<f64>().map_err(|_| "--seconds must be a number".to_string()))?;
    let ndi = sd_ndi::Ndi::get().map_err(|e| e.to_string())?;
    println!("NDI {} from {}", ndi.version(), ndi.path.display());
    let list = ndi.sources(Duration::from_secs_f64(secs.clamp(0.5, 30.0)));
    if list.is_empty() {
        println!("No NDI sources found.");
    }
    for s in list {
        println!("{s}");
    }
    Ok(())
}

/// A running live source for the speed test. The NDI receiver and the camera keep running until
/// this is dropped.
enum Live {
    Media(sd_media::LiveSource),
    Ndi(sd_ndi::Receiver),
}

impl Live {
    fn start(spec: &str, w: u32, h: u32, fps: f64) -> Result<(Self, sd_core::SourceKind, String), String> {
        let (kind, rest) = spec.split_once(':').unwrap_or((spec, ""));
        match kind {
            "pattern" => {
                let s = sd_media::LiveSource::test_pattern(w, h, fps.round() as u32);
                let d = s.description.clone();
                Ok((Live::Media(s), sd_core::SourceKind::TestPattern, d))
            }
            "camera" => {
                let s = sd_media::LiveSource::camera(rest, 1280, 720, fps.round() as u32).map_err(|e| e.to_string())?;
                let d = s.description.clone();
                // No name opens the first camera, but a show has to name one.
                let device = if rest.is_empty() { "0" } else { rest };
                Ok((Live::Media(s), sd_core::SourceKind::Camera { device: device.into() }, d))
            }
            "ndi" if !rest.is_empty() => {
                let ndi = sd_ndi::Ndi::get().map_err(|e| e.to_string())?;
                let r = sd_ndi::Receiver::connect(ndi, rest, "Screen Display speed test").map_err(|e| e.to_string())?;
                Ok((Live::Ndi(r), sd_core::SourceKind::Ndi { source: rest.into() }, format!("NDI {rest}")))
            }
            _ => Err("--live is pattern, camera, camera:<name> or ndi:<source name>".into()),
        }
    }

    fn frames(&self) -> &sd_core::LatestFrame {
        match self {
            Live::Media(s) => s.frames(),
            Live::Ndi(r) => r.frames(),
        }
    }
}

fn pct(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    sorted[((sorted.len() - 1) as f64 * p).round() as usize]
}

fn bench(args: &[String]) -> Result<(), String> {
    let (_, opts) = parse(args)?;
    let (w, h) = size(&opts)?;
    let num = |k: &str, d: f64| -> Result<f64, String> {
        opts.get(k).map_or(Ok(d), |v| v.parse::<f64>().map_err(|_| format!("--{k} must be a number")))
    };
    let seconds = num("seconds", 30.0)?;
    let fps = num("fps", 30.0)?;
    let outputs = num("outputs", 2.0)? as usize;
    if !(1..=2).contains(&outputs) || fps <= 0.0 || seconds <= 0.0 {
        return Err("--outputs is 1 or 2; --fps and --seconds must be above 0".into());
    }
    let format = match opts.get("format").map(String::as_str).unwrap_or("uyvy") {
        "uyvy" => PixelFormat::Uyvy,
        "rgba" => PixelFormat::Rgba,
        f => return Err(format!("unknown format {f}")),
    };

    let gpu = Gpu::headless().map_err(|e| e.to_string())?;
    println!(
        "Speed test on {} ({:?}), {w}x{h} at {fps} fps, {outputs} output(s) as {format:?}, {seconds} s",
        gpu.info.name, gpu.info.backend
    );
    let mut c = Compositor::new(gpu.clone(), w, h);
    c.load_image("bench.png", &bench_picture(1920, 1080));
    c.set_join_url("https://beam.example.org/join/SPEED-TEST");
    let mut show = bench_show();
    let live = match opts.get("live") {
        Some(spec) => {
            let (live, kind, description) = Live::start(spec, 1280, 720, fps)?;
            println!("Live picture in picture: {description}");
            show.apply(Command::SourceAdd { source: sd_core::SourceDef { id: "live".into(), name: description, kind } })
                .map_err(|e| e.to_string())?;
            for scene in ["scene1", "join"] {
                let layer = Layer::new(
                    "pip",
                    "Live",
                    LayerKind::Live { source: "live".into(), fit: Fit::Contain, crop: Default::default() },
                    Rect::new(1240.0, 60.0, 620.0, 349.0),
                );
                show.apply(Command::LayerAdd { layer, scene: Some(scene.into()) }).map_err(|e| e.to_string())?;
            }
            Some(live)
        }
        None => None,
    };
    let (mut live_seen, mut live_uploaded, mut live_age_ms) = (0u64, 0u64, Vec::new());
    let senders: Vec<sd_ndi::Sender> = if opts.contains_key("ndi-out") {
        let ndi = sd_ndi::Ndi::get().map_err(|e| e.to_string())?;
        let names = ["Screen Display Program", "Screen Display Clean"];
        (0..outputs).map(|i| sd_ndi::Sender::new(ndi.clone(), names[i]).map_err(|e| e.to_string())).collect::<Result<_, _>>()?
    } else {
        Vec::new()
    };
    let ndi_fps = fps.round() as u32;
    let send = |i: usize, f: &sd_render::Frame<'_>| {
        if let Some(s) = senders.get(i) {
            s.send(sd_ndi::OutFrame {
                width: f.width,
                height: f.height,
                uyvy: f.format == PixelFormat::Uyvy,
                stride: f.stride,
                data: f.bytes.to_vec(),
                fps: ndi_fps,
            });
        }
    };
    // Output 1 is Program with the drawing; output 2 is the clean feed without it.
    let mut outs: Vec<_> = (0..outputs).map(|_| c.output(format)).collect();

    let frame = Duration::from_secs_f64(1.0 / fps);
    let total = (seconds * fps).round() as u64;
    let start = Instant::now();
    let (mut late, mut encode_ms, mut latency_ms) = (0u64, Vec::new(), vec![Vec::new(); outputs]);
    let mut received = vec![0u64; outputs];
    // Frames the GPU has finished, so a GPU that falls behind gets frames skipped instead of an
    // ever longer queue (what the live engine will do too).
    let done = Arc::new(AtomicU64::new(0));
    let (mut sent, mut skipped) = (0u64, 0u64);
    let mut last_report = Instant::now();
    for n in 0..total {
        let due = start + frame * n as u32;
        if Instant::now() > due + frame {
            late += 1;
        }
        // While waiting for the next frame, hand over finished readbacks as soon as they land,
        // so the latency is measured to the millisecond, not to the next frame.
        loop {
            let _ = gpu.device.poll(sd_render::wgpu_poll());
            for (i, out) in outs.iter_mut().enumerate() {
                out.collect(|f| {
                    received[i] += 1;
                    latency_ms[i].push(f.latency.as_secs_f64() * 1000.0);
                    send(i, &f);
                });
            }
            let now = Instant::now();
            if now >= due {
                break;
            }
            std::thread::sleep((due - now).min(Duration::from_millis(1)));
        }
        let t0 = Instant::now();
        // Someone drawing: 120 points a second in a wandering line, a new stroke every 2 seconds.
        let t = n as f32 / fps as f32;
        if n % (2 * fps as u64).max(1) == 0 {
            let _ = show.apply(Command::InkBegin { x: 200.0, y: 540.0, p: 1.0 });
        }
        let pts: Vec<Point> = (0..(120.0 / fps as f32).ceil() as usize)
            .map(|k| {
                let tt = t + k as f32 / 120.0;
                Point { x: 200.0 + (tt * 300.0) % 1500.0, y: 540.0 + (tt * 3.0).sin() * 300.0, p: 0.6 + 0.4 * (tt * 5.0).sin().abs() }
            })
            .collect();
        let _ = show.apply(Command::InkPoints { points: pts });
        if n % (2 * fps as u64).max(1) == (2 * fps as u64).max(1) - 1 {
            let _ = show.apply(Command::InkEnd {});
        }
        // Clear now and then so the drawing doesn't grow forever, as an operator would.
        if n % (60 * fps as u64).max(1) == 0 && n > 0 {
            let _ = show.apply(Command::InkClear {});
        }
        // Fade between the scenes every 5 seconds.
        if n % (5 * fps as u64).max(1) == 0 && n > 0 {
            let _ = show.apply(Command::TakeFade { ms: 1000 });
        }
        show.tick(frame.as_millis() as u32);

        if sent.saturating_sub(done.load(Ordering::Acquire)) >= 2 {
            skipped += 1;
            encode_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            continue;
        }
        if let Some((number, f)) = live.as_ref().and_then(|l| l.frames().get())
            && number != live_seen
        {
            live_seen = number;
            live_uploaded += 1;
            live_age_ms.push(f.arrived.elapsed().as_secs_f64() * 1000.0);
            c.set_live_frame("live", number, &f);
        }
        let mut enc = gpu.device.create_command_encoder(&Default::default());
        for (i, out) in outs.iter_mut().enumerate() {
            c.encode(&show, out, i == 1, &mut enc);
        }
        gpu.queue.submit([enc.finish()]);
        sent += 1;
        let d = done.clone();
        gpu.queue.on_submitted_work_done(move || {
            d.fetch_add(1, Ordering::AcqRel);
        });
        for out in &mut outs {
            out.submitted();
        }
        encode_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        if last_report.elapsed() > Duration::from_secs(10) {
            last_report = Instant::now();
            println!("  {:.0} s, {} frames", start.elapsed().as_secs_f64(), n + 1);
        }
    }
    let _ = gpu.device.poll(sd_render::wgpu_wait());
    for (i, out) in outs.iter_mut().enumerate() {
        out.collect(|f| {
            received[i] += 1;
            latency_ms[i].push(f.latency.as_secs_f64() * 1000.0);
            send(i, &f);
        });
    }

    encode_ms.sort_by(f64::total_cmp);
    let mut report = json!({
        "adapter": gpu.info.name, "backend": format!("{:?}", gpu.info.backend),
        "width": w, "height": h, "fps": fps, "seconds": seconds, "format": format!("{format:?}"),
        "frames": total, "drawn": sent, "lateTicks": late, "skippedGpuBehind": skipped,
        "frameWorkMs": { "p50": pct(&encode_ms, 0.5), "p99": pct(&encode_ms, 0.99), "max": encode_ms.last().copied().unwrap_or(0.0) },
        "outputs": [],
    });
    if live.is_some() {
        live_age_ms.sort_by(f64::total_cmp);
        println!(
            "Live: {live_uploaded} new frames drawn, newest frame was p50 {:.1} ms old when drawn, p99 {:.1} ms",
            pct(&live_age_ms, 0.5),
            pct(&live_age_ms, 0.99)
        );
        report["live"] =
            json!({ "framesDrawn": live_uploaded, "ageMs": { "p50": pct(&live_age_ms, 0.5), "p99": pct(&live_age_ms, 0.99) } });
    }
    println!("\nFrames: {total}, late ticks: {late}, skipped because the GPU was behind: {skipped}");
    println!("Work per frame (CPU side): p50 {:.2} ms, p99 {:.2} ms", pct(&encode_ms, 0.5), pct(&encode_ms, 0.99));
    for (i, out) in outs.iter().enumerate() {
        latency_ms[i].sort_by(f64::total_cmp);
        let l = &latency_ms[i];
        let name = if i == 0 { "Program" } else { "Clean" };
        println!(
            "{name}: received {} of {sent} drawn, dropped {}, draw-to-bytes latency p50 {:.1} ms, p99 {:.1} ms, max {:.1} ms",
            received[i],
            out.dropped(),
            pct(l, 0.5),
            pct(l, 0.99),
            l.last().copied().unwrap_or(0.0)
        );
        report["outputs"].as_array_mut().unwrap().push(json!({
            "name": name, "received": received[i], "dropped": out.dropped(),
            "latencyMs": { "p50": pct(l, 0.5), "p99": pct(l, 0.99), "max": l.last().copied().unwrap_or(0.0) },
        }));
    }
    if !senders.is_empty() {
        // Let the sender threads finish their last frame before counting.
        std::thread::sleep(Duration::from_millis(200));
        for (i, s) in senders.iter().enumerate() {
            println!("NDI out {}: sent {}, dropped because the sender was busy {}", i + 1, s.sent(), s.dropped());
            report["outputs"][i]["ndi"] = json!({ "sent": s.sent(), "dropped": s.dropped() });
        }
    }
    if let Some(path) = opts.get("report") {
        std::fs::write(path, serde_json::to_string_pretty(&report).unwrap()).map_err(|e| format!("{path}: {e}"))?;
        println!("Report saved to {path}");
    }
    Ok(())
}

/// The engine with no window: Canopy pairs with it, controls the show, and gets a preview
/// picture of the scene on air while it asks for one.
fn serve(args: &[String]) -> Result<(), String> {
    let (_, opts) = parse(args)?;
    // This is a development tool, so it stays out of the folder the released app uses unless told.
    let dir = opts
        .get("data")
        .map(PathBuf::from)
        .or_else(|| sd_store::default_dir().map(|d| d.with_file_name("screen-display-engine-dev")))
        .ok_or("give --data <folder>")?;
    let (mut settings, mut show) = sd_store::load(&dir).map_err(|e| e.to_string())?;
    let port: u16 = opts.get("port").map_or(Ok(settings.control_port), |p| p.parse().map_err(|_| "--port must be a number".to_string()))?;
    // A key given here is for this run; otherwise the saved one is used, or made once and saved.
    let key = match opts.get("key") {
        Some(k) if sd_net::key::is_key(k) => sd_net::key::normalize(k),
        Some(_) => return Err("--key must be 12 letters and digits (no 0, O, 1 or I)".into()),
        None => {
            if !sd_net::key::is_key(&settings.control_key) {
                settings.control_key = sd_net::key::new_key();
            }
            sd_net::key::normalize(&settings.control_key)
        }
    };
    sd_store::save_settings(&dir, &settings).map_err(|e| e.to_string())?;
    // A show named here is only read; the data folder's show is read and kept up to date.
    let own_show = !opts.contains_key("show");
    if let Some(p) = opts.get("show") {
        let text = std::fs::read_to_string(p).map_err(|e| format!("{p}: {e}"))?;
        show = serde_json::from_str::<Show>(&text).map_err(|e| format!("{p}: {e}"))?.repaired();
    }
    let computer = gethostname::gethostname().to_string_lossy().trim_end_matches(".local").to_string();
    let info = sd_core::protocol::AppInfo {
        app: "screen-display".into(),
        name: "Screen Display".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        platform: std::env::consts::OS.into(),
        computer,
    };
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(async move {
        let hub = sd_net::Hub::new(show);
        let cfg =
            sd_net::ControlConfig { port, bonjour: !opts.contains_key("no-bonjour"), ..sd_net::ControlConfig::new(key.clone(), info) };
        let server = sd_net::ControlServer::start(cfg, hub.clone()).await.map_err(|e| e.to_string())?;
        println!("Canopy control is on port {} with pairing key {}", server.addr().port(), sd_net::key::format(&key));
        println!("Press Ctrl+C to stop.");

        // Previews are drawn on the GPU only while a client asks for them.
        let gpu = Gpu::headless().ok();
        let mut previewer: Option<(Compositor, sd_render::Output, u32)> = None;
        let mut tick = tokio::time::interval(Duration::from_millis(33));
        let mut last_preview = Instant::now();
        let mut changes = hub.subscribe();
        let mut save = tokio::time::interval(Duration::from_secs(1));
        let mut unsaved = false;
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = save.tick() => {
                    while !matches!(changes.try_recv(), Err(TryRecvError::Empty | TryRecvError::Closed)) {
                        unsaved = true;
                    }
                    if unsaved && own_show {
                        let show = hub.show().clone();
                        match sd_store::save_show(&dir, &show) {
                            Ok(()) => unsaved = false,
                            Err(e) => eprintln!("{e}"),
                        }
                    }
                    continue;
                }
                _ = tokio::signal::ctrl_c() => break,
            }
            hub.tick(33);
            let Some((fps, width)) = server.preview_wanted() else {
                previewer = None;
                continue;
            };
            let Some(gpu) = &gpu else { continue };
            if last_preview.elapsed() < Duration::from_millis(1000 / fps.max(1) as u64) {
                continue;
            }
            last_preview = Instant::now();
            let height = width * 9 / 16;
            if previewer.as_ref().is_none_or(|p| p.2 != width) {
                let c = Compositor::new(gpu.clone(), width, height);
                let out = c.output(PixelFormat::Rgba);
                previewer = Some((c, out, width));
            }
            let (c, out, _) = previewer.as_mut().unwrap();
            let show = hub.show().clone();
            c.render(&show, out, false);
            if let Some(px) = out.read_now(gpu) {
                let rgb = image::DynamicImage::ImageRgba8(image::RgbaImage::from_raw(width, height, px).unwrap()).to_rgb8();
                let mut jpeg = Vec::new();
                if image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 70).encode_image(&rgb).is_ok() {
                    server.send_preview(&jpeg, width, height);
                }
            }
        }
        server.stop().await;
        if own_show {
            sd_store::save_show(&dir, &hub.show()).map_err(|e| e.to_string())?;
        }
        Ok::<(), String>(())
    })
}
