//! The running engine. One thread owns the GPU and draws the show on air 30 times a second to the
//! windows the app attached and to NDI. The app only sends commands and reads state, so nothing
//! its interface does can hold a frame back.

pub mod beam;
pub mod control;
pub mod midi;
pub mod remote;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, SyncSender, channel, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use sd_core::layer::{Background, LayerKind};
use sd_core::quiz::Question;
use sd_core::{Command, LatestFrame, Show, SourceKind, VideoFrame};
use sd_net::Hub;
use sd_net::beam::QuizScreen;
use sd_render::{Compositor, Gpu, Output, PixelFormat};
const WIDTH: u32 = 1920;
const HEIGHT: u32 = 1080;
const FPS: u32 = 30;
/// Where pictures used by the show are kept, inside the data folder.
pub const IMAGES: &str = "images";
/// What the NDI source names start with when none is set.
const NDI_NAME: &str = "Screen Display";
const SYPHON_NAME: &str = "Screen Display Program";

#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub frames: u64,
    /// Frames that started more than a frame late.
    pub late: u64,
    /// Window pictures that could not be shown (hidden, covered or busy).
    pub missed_presents: u64,
    pub windows: u32,
    pub ndi_sent: u64,
    pub ndi_dropped: u64,
    pub camera_frames: u64,
    /// The last thing that went wrong, empty when nothing has.
    pub error: String,
}

/// More than this and the Wi-Fi and the decoder are the limit, not the canvas.
const MAX_PHONE_VIDEO: usize = 8;

enum Msg {
    Attach { id: u32, layer: usize, width: u32, height: u32 },
    Resize { id: u32, width: u32, height: u32 },
    Detach { id: u32, done: SyncSender<()> },
    Watch { id: u32, scene: String },
    Syphon(bool),
    Ndi(bool),
    NdiSetup { name: String, clean: bool },
    Join(String),
    Stop,
}

pub struct Engine {
    hub: Hub,
    tx: Sender<Msg>,
    stats: Arc<Mutex<Stats>>,
    thread: Mutex<Option<JoinHandle<()>>>,
    dir: PathBuf,
    midi: Arc<midi::Map>,
    listener: Mutex<Option<midi::Listener>>,
    remote: remote::Remote,
    videos: Videos,
    beam: beam::Beam,
    control: control::Control,
    /// Saves the show as it changes; dropping the sender ends it.
    saver: Mutex<Option<(Sender<()>, JoinHandle<()>)>>,
    previewing: AtomicBool,
    /// Phones the host asked to see, newest first, ahead of the other previews.
    preferred: Mutex<Vec<String>>,
}

impl Engine {
    /// Loads the saved show from `dir` and starts drawing.
    pub fn start(dir: PathBuf) -> Result<Self, String> {
        let (settings, show) = sd_store::load(&dir).map_err(|e| e.to_string())?;
        let hub = Hub::new(show);
        let stats = Arc::new(Mutex::new(Stats::default()));
        let (tx, rx) = channel();
        let gpu = Gpu::headless().map_err(|e| e.to_string())?;
        let videos = Videos::default();
        let canopy = control::Slot::default();
        let beam = beam::Beam::new(&dir)?;
        let quiz = beam.screen.clone();
        let thread = {
            let canopy = canopy.clone();
            let (hub, stats, videos) = (hub.clone(), stats.clone(), videos.clone());
            let images = dir.join(IMAGES);
            std::thread::Builder::new()
                .name("engine".into())
                .spawn(move || run(gpu, hub, stats, rx, &images, &videos, &canopy, &quiz))
                .map_err(|e| e.to_string())?
        };
        let midi = Arc::new(midi::Map::new(hub.clone(), dir.clone(), settings));
        let listener = Mutex::new(Some(midi::Listener::start(midi.clone())));
        let remote = remote::Remote::new(hub.clone(), midi.clone())?;
        let control = control::Control::new(hub.clone(), midi.clone(), canopy)?;
        let saver = Mutex::new(Some(autosave(hub.clone(), dir.clone())?));
        let engine = Engine {
            hub,
            tx,
            stats,
            thread: Mutex::new(Some(thread)),
            dir,
            midi,
            listener,
            remote,
            videos,
            beam,
            control,
            saver,
            previewing: AtomicBool::new(false),
            preferred: Mutex::default(),
        };
        engine.send_ndi_setup();
        Ok(engine)
    }

    /// A command as JSON, in the protocol 1 shape: `{"c":"pen.set","pen":2}`.
    pub fn command(&self, json: &str) -> Result<(), String> {
        let cmd: Command = serde_json::from_str(json).map_err(|e| e.to_string())?;
        self.hub.apply(cmd).map(|_| ()).map_err(|e| e.to_string())
    }

    pub fn save_show_as(&self, path: &str) -> Result<(), String> {
        sd_store::save_show_file(Path::new(path), self.show()).map_err(|e| e.to_string())
    }

    pub fn open_show(&self, path: &str) -> Result<(), String> {
        self.hub.replace(sd_store::open_show_file(Path::new(path)).map_err(|e| e.to_string())?);
        Ok(())
    }

    /// A frame of a video source the app is playing. Only the newest one is kept.
    pub fn video_frame(&self, source: &str, frame: VideoFrame) {
        let known = matches!(self.hub.show().source(source).map(|s| &s.kind), Some(SourceKind::Video { .. } | SourceKind::Phone { .. }));
        if known {
            self.videos.lock().unwrap_or_else(|e| e.into_inner()).entry(source.to_string()).or_default().put(frame);
        }
    }

    pub fn show(&self) -> Show {
        self.hub.show().clone()
    }

    pub fn stats(&self) -> Stats {
        self.stats.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Draws into a window from now on.
    ///
    /// # Safety
    /// `layer` must point to a `CAMetalLayer` that stays alive until [`Engine::detach`] returns.
    pub unsafe fn attach(&self, id: u32, layer: usize, width: u32, height: u32) {
        let _ = self.tx.send(Msg::Attach { id, layer, width, height });
    }

    /// Window `id` shows this scene, on screen or not, a few times a second: a multiview tile.
    pub fn watch(&self, id: u32, scene: &str) {
        let _ = self.tx.send(Msg::Watch { id, scene: scene.to_string() });
    }

    pub fn resize(&self, id: u32, width: u32, height: u32) {
        let _ = self.tx.send(Msg::Resize { id, width, height });
    }

    /// Returns once the engine has let go of the window.
    pub fn detach(&self, id: u32) {
        let (done, wait) = sync_channel(1);
        if self.tx.send(Msg::Detach { id, done }).is_ok() {
            let _ = wait.recv_timeout(Duration::from_secs(5));
        }
    }

    /// Shares the program picture with other apps on this Mac.
    pub fn set_syphon(&self, on: bool) {
        let _ = self.tx.send(Msg::Syphon(on));
    }

    pub fn set_ndi(&self, on: bool) {
        let _ = self.tx.send(Msg::Ndi(on));
    }

    pub fn midi_status(&self) -> midi::Status {
        self.midi.status()
    }

    /// The next note played is bound to `action`; an empty name stops waiting.
    pub fn midi_learn(&self, action: &str) {
        self.midi.learn(action);
    }

    pub fn midi_unbind(&self, action: &str) {
        self.midi.bind(action, None);
    }

    /// Listens to the input with this name only; empty means all.
    pub fn midi_select(&self, input: &str) {
        self.midi.select(input);
    }

    /// The last on-screen notice, numbered so a new one can be told from the one before.
    pub fn notice(&self) -> (u64, String) {
        self.hub.notice()
    }

    pub fn options(&self) -> remote::Options {
        self.remote.options()
    }

    pub fn set_options(&self, options: remote::Options) {
        self.remote.set_options(options);
        self.send_ndi_setup();
    }

    fn send_ndi_setup(&self) {
        let o = self.remote.options();
        let _ = self.tx.send(Msg::NdiSetup { name: o.ndi_name, clean: o.ndi_clean });
    }

    pub fn remote_status(&self) -> remote::Status {
        self.remote.status()
    }

    /// Serves the web remote, or stops serving it; remembered for next time.
    pub fn remote_set_on(&self, on: bool) {
        self.remote.set_on(on);
    }

    /// Takes a PIN of 4 to 8 digits; empty makes a new one.
    pub fn remote_set_pin(&self, pin: &str) {
        self.remote.set_pin(pin);
    }

    /// Moves when a controller changes the show.
    pub fn revision(&self) -> u64 {
        self.hub.revision()
    }

    pub fn control_status(&self) -> control::Status {
        self.control.status()
    }

    /// Lets Canopy control the app, or stops; remembered for next time.
    pub fn control_set_on(&self, on: bool) {
        self.control.set_on(on);
    }

    pub fn control_new_key(&self) {
        self.control.new_key();
    }

    /// How the app's outputs, web remote and Beam stand, as JSON.
    pub fn control_report(&self, json: &str) {
        self.control.report(json);
    }

    /// What controllers asked the app to do since the last call, each as JSON.
    pub fn control_requests(&self) -> Vec<String> {
        self.control.requests()
    }

    /// Lets phones join, or stops; the join code on the canvas follows.
    pub fn beam_set_on(&self, on: bool) {
        let url = self.beam.set_on(on);
        let _ = self.tx.send(Msg::Join(url));
    }

    /// Uses the organization's own certificate for Beam; phones then join with nothing to install.
    pub fn beam_set_domain(&self, domain: &str, cert: &str, key: &str) -> Result<(), String> {
        self.beam.set_domain(domain, cert.as_ref(), key.as_ref())?;
        self.beam_restart();
        Ok(())
    }

    pub fn beam_clear_domain(&self) -> Result<(), String> {
        self.beam.clear_domain()?;
        self.beam_restart();
        Ok(())
    }

    fn beam_restart(&self) {
        if self.beam.wanted() {
            self.beam_set_on(true);
        }
    }

    pub fn beam_status(&self) -> beam::Status {
        if self.beam.moved() {
            self.beam_set_on(true);
        }
        // Only phones that are on the canvas, or being previewed, send video; the rest leave the Wi-Fi alone.
        let online: Vec<String> = self.beam.status().phones.into_iter().filter(|p| p.online && !p.no_video).map(|p| p.id).collect();
        let preview = self.previewing.load(Ordering::Relaxed);
        let first = self.preferred.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let (wanted, live) = wanted_phones(&self.hub.show().clone(), &online, preview, &first);
        self.beam.with(|s| {
            s.want_video(&wanted);
            s.sharpen(&live);
        });
        let phones = self.phone_sources();
        let status = self.beam.status();
        // A phone that left, or lost its link, mustn't stay on screen as a frozen picture.
        let here = |phone: &str| status.phones.iter().any(|p| p.video && p.id == phone);
        let mut videos = self.videos.lock().unwrap_or_else(|e| e.into_inner());
        for (source, phone) in &phones {
            // Emptied, not removed: the drawing thread then lets go of the picture it holds.
            if !here(phone)
                && let Some(frames) = videos.get_mut(source)
            {
                *frames = LatestFrame::default();
            }
        }
        status
    }

    /// The show's phone sources that some scene draws, as (source id, phone id).
    fn phone_sources(&self) -> Vec<(String, String)> {
        let show = self.hub.show().clone();
        let used: Vec<&str> = show.scenes.iter().flat_map(|scene| show.sources_in(&scene.id)).collect();
        let phone = |s: &sd_core::SourceDef| match &s.kind {
            SourceKind::Phone { phone } if used.contains(&s.id.as_str()) => Some((s.id.clone(), phone.clone())),
            _ => None,
        };
        show.sources.iter().filter_map(phone).collect()
    }

    /// The phones' pictures since the last call, as H.264 for the app to decode, each with the
    /// source that draws it, or an empty one for a preview.
    pub fn phone_video(&self) -> Vec<(String, sd_net::beam::Sample)> {
        let mut samples = Vec::new();
        self.beam.with(|s| samples = s.take_video());
        if samples.is_empty() {
            return Vec::new();
        }
        let sources = self.phone_sources();
        let named = |sample: sd_net::beam::Sample| {
            let source = sources.iter().find(|(_, p)| *p == sample.id).map(|(id, _)| id.clone());
            (source.unwrap_or_default(), sample)
        };
        samples.into_iter().map(named).collect()
    }

    /// Asks a phone for a whole picture.
    pub fn phone_keyframe(&self, phone: &str) {
        self.beam.with(|s| s.keyframe(phone));
    }

    /// While on, every phone sends its camera, for the show control view.
    pub fn beam_preview(&self, on: bool) {
        self.previewing.store(on, Ordering::Relaxed);
    }

    /// Gives a phone one of the preview places, for when more have joined than can send video.
    pub fn beam_prefer(&self, phone: &str) {
        let mut preferred = self.preferred.lock().unwrap_or_else(|e| e.into_inner());
        preferred.retain(|p| p != phone);
        preferred.insert(0, phone.to_string());
        preferred.truncate(MAX_PHONE_VIDEO);
    }

    pub fn beam_light(&self, phone: Option<&str>, on: bool) {
        self.beam.with(|s| s.set_light(phone, on));
    }

    pub fn beam_set_look(&self, look: sd_net::beam::Look) {
        self.beam.set_look(look);
    }

    pub fn beam_start(&self, bpm: f64, seconds: f64, flashes: u32) {
        self.beam.with(|s| _ = s.start_show(bpm, seconds, flashes));
    }

    /// The quiz's questions as JSON, empty before any are written.
    pub fn quiz_questions(&self) -> Result<String, String> {
        let questions = sd_store::load_quiz(&self.dir).map_err(|e| e.to_string())?;
        serde_json::to_string(&questions).map_err(|e| e.to_string())
    }

    /// Keeps the questions as written, unfinished ones too; they are checked when the quiz starts.
    pub fn quiz_save(&self, json: &str) -> Result<(), String> {
        let questions: Vec<Question> = serde_json::from_str(json).map_err(|e| e.to_string())?;
        sd_store::save_quiz(&self.dir, &questions).map_err(|e| e.to_string())
    }

    /// "start" opens the lobby, "next" moves on a step, "end" stops. `teams` counts only at the start.
    pub fn quiz_do(&self, action: &str, teams: u32) -> Result<(), String> {
        if !self.beam.running() {
            return Err("Let phones join first".into());
        }
        let mut done = Ok(());
        match action {
            "start" => {
                let questions = sd_store::load_quiz(&self.dir).map_err(|e| e.to_string())?;
                self.beam.with(|s| done = s.quiz_start(questions, teams as usize));
            }
            "next" => self.beam.with(|s| s.quiz_next()),
            "end" => self.beam.with(|s| s.quiz_end()),
            _ => done = Err("start, next or end".into()),
        }
        done
    }

    /// The quiz as it stands, as JSON.
    pub fn quiz_view(&self) -> String {
        let view = self.beam.screen.lock().unwrap_or_else(|e| e.into_inner()).clone();
        serde_json::to_string(&view).unwrap_or_default()
    }

    /// When the sequence's first step is, in Unix milliseconds; 0 while phones can't join.
    pub fn beam_sequence(&self, bpm: f64, rows: &[u16]) -> u64 {
        let mut start = 0;
        self.beam.with(|s| start = s.play_sequence(bpm, rows));
        start
    }

    pub fn beam_stop(&self) {
        self.beam.with(|s| s.stop_show());
    }

    pub fn beam_flash(&self, on_ms: u32) {
        self.beam.with(|s| s.flash(on_ms));
    }

    pub fn save(&self) -> Result<(), String> {
        sd_store::save_settings(&self.dir, &self.midi.settings.lock().unwrap_or_else(|e| e.into_inner())).map_err(|e| e.to_string())?;
        sd_store::save_show(&self.dir, &self.show()).map_err(|e| e.to_string())
    }

    pub fn stop(&self) -> Result<(), String> {
        self.control.close();
        self.remote.close();
        self.beam.set_on(false);
        drop(self.listener.lock().unwrap_or_else(|e| e.into_inner()).take());
        // Ended first, so it can't write at the same time as the last save.
        if let Some((end, thread)) = self.saver.lock().unwrap_or_else(|e| e.into_inner()).take() {
            drop(end);
            let _ = thread.join();
        }
        let _ = self.tx.send(Msg::Stop);
        if let Some(t) = self.thread.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = t.join();
        }
        self.save()
    }
}

/// How much of a service a crash can lose.
const AUTOSAVE: Duration = Duration::from_secs(2);

/// On a thread of its own: writing waits for the disk, which mustn't stall a picture.
fn autosave(hub: Hub, dir: PathBuf) -> Result<(Sender<()>, JoinHandle<()>), String> {
    let (end, ended) = channel::<()>();
    let mut saved = hub.show().clone();
    let thread = std::thread::Builder::new()
        .name("autosave".into())
        .spawn(move || {
            while let Err(RecvTimeoutError::Timeout) = ended.recv_timeout(AUTOSAVE) {
                let show = hub.show().clone();
                if show != saved {
                    match sd_store::save_show(&dir, &show) {
                        Ok(()) => saved = show,
                        Err(e) => eprintln!("{e}"),
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok((end, thread))
}

struct Window {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    blitter: wgpu::util::TextureBlitter,
}

#[cfg(target_vendor = "apple")]
fn open_window(gpu: &Gpu, layer: usize, width: u32, height: u32) -> Result<Window, String> {
    // Safety: the caller of `attach` keeps the layer alive until `detach` returns.
    let surface =
        unsafe { gpu.instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer as *mut std::ffi::c_void)) }
            .map_err(|e| e.to_string())?;
    let mut config = surface.get_default_config(&gpu.adapter, width.max(1), height.max(1)).ok_or("this window can't be drawn into")?;
    // No sRGB curve: the show's colors are already the ones to put on screen.
    config.format = wgpu::TextureFormat::Bgra8Unorm;
    config.present_mode = wgpu::PresentMode::Fifo;
    surface.configure(&gpu.device, &config);
    Ok(Window { surface, config, blitter: wgpu::util::TextureBlitter::new(&gpu.device, wgpu::TextureFormat::Bgra8Unorm) })
}

#[cfg(not(target_vendor = "apple"))]
fn open_window(_: &Gpu, _: usize, _: u32, _: u32) -> Result<Window, String> {
    // The Windows app will attach its own kind of surface.
    Err("windows can't be drawn into on this system yet".into())
}

/// Draws the program picture into a window. False when the window could not take a frame.
fn present(gpu: &Gpu, w: &Window, program: &Output) -> bool {
    use wgpu::CurrentSurfaceTexture as S;
    let frame = match w.surface.get_current_texture() {
        S::Success(f) | S::Suboptimal(f) => f,
        S::Outdated | S::Lost => {
            w.surface.configure(&gpu.device, &w.config);
            return false;
        }
        _ => return false,
    };
    let view = frame.texture.create_view(&Default::default());
    let mut enc = gpu.device.create_command_encoder(&Default::default());
    w.blitter.copy(&gpu.device, &mut enc, program.view(), &view);
    gpu.queue.submit([enc.finish()]);
    gpu.queue.present(frame);
    true
}

/// The picture files the show's layers name.
fn pictures(show: &Show) -> impl Iterator<Item = &str> {
    let layers = show.scenes.iter().flat_map(|s| &s.layers).filter_map(|l| match &l.kind {
        LayerKind::Image { file, .. } | LayerKind::Background(Background::Image { file, .. }) => Some(file.as_str()),
        _ => None,
    });
    layers.chain((!show.logo.is_empty()).then_some(show.logo.as_str()))
}

/// The NDI sources on the network, after two seconds of looking. Empty without the NDI runtime.
pub fn ndi_sources() -> Vec<String> {
    sd_ndi::Ndi::get().map(|n| n.sources(Duration::from_secs(2))).unwrap_or_default()
}

/// Whether NDI's runtime loads.
pub fn ndi_available() -> bool {
    sd_ndi::Ndi::get().is_ok()
}

/// Where a live picture comes from.
#[derive(Clone, PartialEq)]
enum Feed {
    /// A camera by name, or the test pattern.
    Camera(Option<String>),
    Ndi(String),
}

/// The cameras and NDI sources any scene draws, by source id. All stay open, so that cutting or
/// fading to a scene never waits for one to start.
fn wanted_cameras(show: &Show) -> HashMap<String, Feed> {
    let used = show.scenes.iter().flat_map(|scene| show.sources_in(&scene.id));
    used.filter_map(|id| match &show.source(id)?.kind {
        SourceKind::Camera { device } => Some((id.to_string(), Feed::Camera(Some(device.clone())))),
        SourceKind::TestPattern => Some((id.to_string(), Feed::Camera(None))),
        SourceKind::Ndi { source } => Some((id.to_string(), Feed::Ndi(source.clone()))),
        SourceKind::Video { .. } | SourceKind::Phone { .. } => None,
    })
    .collect()
}

/// The newest frame of each video the app is playing.
type Videos = Arc<Mutex<HashMap<String, LatestFrame>>>;

type Opening = Receiver<Result<Live, String>>;

enum Live {
    Camera(sd_media::LiveSource),
    Ndi(sd_ndi::Receiver),
}

impl Live {
    fn frames(&self) -> Option<(u64, VideoFrame)> {
        match self {
            Live::Camera(s) => s.frames().get(),
            Live::Ndi(r) => r.frames().get(),
        }
    }
}

/// One camera or NDI source. It can take seconds to open (or wait on a permission question), so
/// it opens on a thread of its own.
struct Camera {
    from: Feed,
    source: Option<Live>,
    opening: Option<Opening>,
    error: String,
    seen: u64,
}

impl Camera {
    fn open(from: Feed) -> Self {
        let (tx, rx) = channel();
        let wanted = from.clone();
        std::thread::spawn(move || {
            let source = match wanted {
                Feed::Camera(Some(device)) => {
                    sd_media::LiveSource::camera(&device, 1280, 720, FPS).map(Live::Camera).map_err(|e| e.to_string())
                }
                Feed::Camera(None) => Ok(Live::Camera(sd_media::LiveSource::test_pattern(1280, 720, FPS))),
                Feed::Ndi(name) => {
                    sd_ndi::Ndi::get().and_then(|n| sd_ndi::Receiver::connect(n, &name, NDI_NAME)).map(Live::Ndi).map_err(|e| e.to_string())
                }
            };
            let _ = tx.send(source);
        });
        Camera { from, source: None, opening: Some(rx), error: String::new(), seen: 0 }
    }

    /// Closing can wait up to a second on a stuck camera, so it is not done on the engine's thread.
    fn close(&mut self) {
        if let Some(old) = self.source.take() {
            std::thread::spawn(move || drop(old));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run(
    gpu: Arc<Gpu>,
    hub: Hub,
    stats: Arc<Mutex<Stats>>,
    rx: Receiver<Msg>,
    images: &Path,
    videos: &Videos,
    canopy: &control::Slot,
    quiz: &QuizScreen,
) {
    let mut c = Compositor::new(gpu.clone(), WIDTH, HEIGHT);
    let mut program = c.output(PixelFormat::None);
    // One sender for Program and, if asked for, one for the clean feed (true).
    let mut ndi: Vec<(sd_ndi::Sender, Output, bool)> = Vec::new();
    let (mut ndi_on, mut ndi_setup) = (false, (String::new(), false));
    let mut syphon: Option<sd_share::Server> = None;
    // Cameras follow the show: each is open while something on screen uses it.
    let mut cameras: HashMap<String, Camera> = HashMap::new();
    // Pictures are read on threads of their own, so the outputs keep running meanwhile.
    let (picture_tx, picture_rx) = channel();
    let mut asked: HashSet<String> = HashSet::new();
    let mut windows: HashMap<u32, Window> = HashMap::new();
    // Reported only while they still apply: the camera or picture they are about is in use.
    let mut bad_pictures: HashMap<String, String> = HashMap::new();
    let mut other_error = String::new();
    // Why NDI or Syphon could not start; gone once it is switched off or starts.
    let (mut ndi_error, mut syphon_error) = (String::new(), String::new());
    let mut s = Stats::default();
    let period = Duration::from_secs(1) / FPS;
    let mut due = Instant::now();
    // What is under the drawing, read back only while a web remote is watching.
    let mut under: Option<Output> = None;
    // Multiview: which scene each tile window shows, and the picture they are drawn with.
    let mut watched: HashMap<u32, String> = HashMap::new();
    let mut tile: Option<Output> = None;
    let jpegs = remote::encoder(hub.clone());
    // Canopy's preview: drawn only while a controller asks, at the rate it asks for.
    let previews = control::previewer(canopy.clone());
    let mut shown: Option<Output> = None;
    let mut preview_due = Instant::now();
    loop {
        // Cloned, so that drawing it doesn't hold up the phones' answers.
        let view = quiz.lock().unwrap_or_else(|e| e.into_inner()).clone();
        c.set_quiz(&view);
        let mut restart_ndi = false;
        while let Ok(msg) = rx.try_recv() {
            match msg {
                Msg::Attach { id, layer, width, height } => match open_window(&gpu, layer, width, height) {
                    Ok(w) => {
                        windows.insert(id, w);
                    }
                    Err(e) => other_error = e,
                },
                Msg::Watch { id, scene } => _ = watched.insert(id, scene),
                Msg::Join(url) => c.set_join_url(&url),
                Msg::Resize { id, width, height } => {
                    if let Some(w) = windows.get_mut(&id) {
                        (w.config.width, w.config.height) = (width.max(1), height.max(1));
                        w.surface.configure(&gpu.device, &w.config);
                    }
                }
                Msg::Detach { id, done } => {
                    windows.remove(&id);
                    watched.remove(&id);
                    let _ = done.send(());
                }
                Msg::Syphon(false) => {
                    syphon = None;
                    syphon_error.clear();
                }
                Msg::Syphon(true) if syphon.is_none() => match sd_share::Server::new(&gpu.device, SYPHON_NAME) {
                    Ok(server) => {
                        syphon = Some(server);
                        syphon_error.clear();
                    }
                    Err(e) => syphon_error = e,
                },
                Msg::Syphon(true) => {}
                Msg::Ndi(on) if on != ndi_on || (on && ndi.is_empty()) => {
                    ndi_on = on;
                    restart_ndi = true;
                }
                Msg::Ndi(_) => {}
                Msg::NdiSetup { name, clean } => {
                    if ndi_setup != (name.clone(), clean) {
                        ndi_setup = (name, clean);
                        restart_ndi = true;
                    }
                }
                Msg::Stop => return,
            }
        }

        if restart_ndi {
            // The old sources go first: a name can't be taken twice.
            ndi.clear();
            ndi_error.clear();
            if ndi_on {
                let base = if ndi_setup.0.is_empty() { NDI_NAME } else { &ndi_setup.0 };
                for (suffix, clean) in [("Program", false), ("Clean", true)] {
                    if clean && !ndi_setup.1 {
                        continue;
                    }
                    let name = format!("{base} {suffix}");
                    match sd_ndi::Ndi::get().and_then(|n| sd_ndi::Sender::new(n, &name)) {
                        Ok(sender) => ndi.push((sender, c.output(PixelFormat::Uyvy), clean)),
                        Err(e) => ndi_error = e.to_string(),
                    }
                }
            }
        }

        let now = Instant::now();
        if now > due + period {
            s.late += 1;
            due = now;
        }
        hub.tick(1000 / FPS);
        let show = hub.show().clone();

        for file in pictures(&show) {
            if !asked.contains(file) {
                asked.insert(file.to_string());
                let (tx, path, file) = (picture_tx.clone(), images.join(file), file.to_string());
                std::thread::spawn(move || {
                    let _ = tx.send((file, image::open(path).map(|i| i.to_rgba8())));
                });
            }
        }
        while let Ok((file, result)) = picture_rx.try_recv() {
            match result {
                Ok(picture) if c.load_image(&file, &picture) => {}
                Ok(_) => _ = bad_pictures.insert(file.clone(), format!("{file} is too large to draw")),
                Err(e) => _ = bad_pictures.insert(file.clone(), format!("{file} could not be read: {e}")),
            }
        }

        // A camera that failed is not retried until the show asks for something else.
        let wanted = wanted_cameras(&show);
        cameras.retain(|id, camera| {
            let keep = wanted.get(id) == Some(&camera.from);
            if !keep {
                c.forget_live(id);
                camera.close();
            }
            keep
        });
        for (id, from) in wanted {
            let camera = cameras.entry(id).or_insert_with(|| Camera::open(from));
            if let Some(result) = camera.opening.as_ref().and_then(|rx| rx.try_recv().ok()) {
                camera.opening = None;
                match result {
                    Ok(source) => camera.source = Some(source),
                    Err(e) => camera.error = e,
                }
            }
        }
        for (id, camera) in &mut cameras {
            if let Some((number, frame)) = camera.source.as_ref().and_then(|l| l.frames())
                && number != camera.seen
            {
                camera.seen = number;
                s.camera_frames += 1;
                c.set_live_frame(id, number, &frame);
            }
        }
        videos.lock().unwrap_or_else(|e| e.into_inner()).retain(|id, frames| {
            // A video that has left the screen is forgotten, so its last picture can't flash up
            // when it next starts from the top.
            let scenes = [Some(&show.program), show.take.as_ref().map(|t| &t.from)];
            let keep = scenes.into_iter().flatten().any(|scene| show.sources_in(scene).contains(&id.as_str()));
            match frames.get() {
                Some((number, frame)) if keep => c.set_live_frame(id, number, &frame),
                _ => c.forget_live(id),
            }
            keep
        });
        c.render(&show, &mut program, false);
        if let Some(server) = &syphon {
            server.publish(&gpu.queue, program.texture());
        }
        let (mut sent, mut dropped) = (0, 0);
        for (sender, out, clean) in &mut ndi {
            c.render(&show, out, *clean);
            let _ = gpu.device.poll(sd_render::wgpu_poll());
            out.collect(|f| {
                sender.send(sd_ndi::OutFrame {
                    width: f.width,
                    height: f.height,
                    uyvy: true,
                    stride: f.stride,
                    data: f.bytes.to_vec(),
                    fps: FPS,
                });
            });
            sent += sender.sent();
            dropped += sender.dropped() + out.dropped();
        }
        if !ndi.is_empty() {
            (s.ndi_sent, s.ndi_dropped) = (sent, dropped);
        }
        if hub.picture_wanted() && sd_net::has_picture(&show) {
            let out = under.get_or_insert_with(|| c.output(PixelFormat::Rgba));
            c.render(&show, out, true);
            let _ = gpu.device.poll(sd_render::wgpu_poll());
            let area = show.area_rect();
            out.collect(|f| {
                // A picture still being compressed means this one is skipped.
                let _ = jpegs.try_send((f.bytes.to_vec(), f.stride, area));
            });
        } else if under.take().is_some() || !sd_net::has_picture(&show) {
            hub.put_picture(None);
        }
        let want = canopy.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|s| s.preview_wanted());
        if let Some((fps, width)) = want
            && now >= preview_due
        {
            preview_due = now + Duration::from_millis(1000 / u64::from(fps));
            let out = shown.get_or_insert_with(|| c.output(PixelFormat::Rgba));
            c.render(&show, out, false);
            let _ = gpu.device.poll(sd_render::wgpu_poll());
            out.collect(|f| {
                let _ = previews.try_send((f.bytes.to_vec(), f.stride, f.width, f.height, width));
            });
        } else if want.is_none() {
            shown = None;
        }
        for (_, w) in windows.iter().filter(|(id, _)| !watched.contains_key(id)) {
            if !present(&gpu, w, &program) {
                s.missed_presents += 1;
            }
        }
        // One tile a frame, in turn, so the outputs don't wait for a row of them.
        let mut tiles: Vec<_> = watched.iter().filter_map(|(id, scene)| Some((windows.get(id)?, scene, *id))).collect();
        tiles.sort_by_key(|t| t.2);
        if !tiles.is_empty() {
            let (w, scene, _) = tiles[s.frames as usize % tiles.len()];
            if show.scene(scene).is_some() {
                let mut other = show.clone();
                // Tiles show the scenes themselves, even while the outputs are blanked.
                (other.program, other.take, other.blank) = (scene.clone(), None, sd_core::Blank::Off);
                let out = tile.get_or_insert_with(|| c.output(PixelFormat::Rgba));
                c.render(&other, out, false);
                present(&gpu, w, out);
            }
        }
        s.error = [
            cameras.values().map(|c| c.error.as_str()).find(|e| !e.is_empty()).unwrap_or_default(),
            pictures(&show).find_map(|f| bad_pictures.get(f)).map_or("", String::as_str),
            &ndi_error,
            &syphon_error,
            &other_error,
        ]
        .into_iter()
        .find(|e| !e.is_empty())
        .unwrap_or_default()
        .to_string();
        s.frames += 1;
        s.windows = windows.len() as u32;
        stats.lock().unwrap_or_else(|e| e.into_inner()).clone_from(&s);

        due += period;
        std::thread::sleep(due.saturating_duration_since(Instant::now()));
    }
}

/// The phones to ask for video, most needed first, and which of them are on air. The limit drops
/// previews before it drops a phone that is on the canvas.
fn wanted_phones(show: &sd_core::Show, online: &[String], preview: bool, first: &[String]) -> (Vec<String>, Vec<String>) {
    let drawn = |scene: &str| -> Vec<String> {
        let phone = |id: &str| match &show.sources.iter().find(|s| s.id == id)?.kind {
            SourceKind::Phone { phone } => Some(phone.clone()),
            _ => None,
        };
        show.sources_in(scene).into_iter().filter_map(phone).collect()
    };
    let live = drawn(&show.program);
    let mut wanted = Vec::new();
    let previews = first.iter().chain(online).filter(|_| preview).cloned();
    for phone in live.iter().cloned().chain(show.scenes.iter().flat_map(|s| drawn(&s.id))).chain(previews) {
        // A saved box for a phone that has gone mustn't take a place from one that is here.
        if online.contains(&phone) && !wanted.contains(&phone) {
            wanted.push(phone);
        }
    }
    wanted.truncate(MAX_PHONE_VIDEO);
    (wanted, live)
}

#[cfg(test)]
mod phone_tests {
    use super::*;

    #[test]
    fn a_change_is_saved_without_quitting() {
        let dir = std::env::temp_dir().join(format!("sd-autosave-{}", std::process::id()));
        let hub = sd_net::Hub::new(sd_core::Show::new());
        let (end, thread) = super::autosave(hub.clone(), dir.clone()).unwrap();
        hub.apply(serde_json::from_str(r#"{"c":"cue.add","id":"a"}"#).unwrap()).unwrap();
        // A slow disk gets time.
        let saved = |_| {
            std::thread::sleep(std::time::Duration::from_millis(100));
            sd_store::load(&dir).is_ok_and(|(_, show)| show.cues.len() == 1)
        };
        assert!((0..150).any(saved));
        drop(end);
        thread.join().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_phone_on_air_outlasts_the_previews() {
        let mut show = sd_core::Show::new();
        let source = serde_json::json!({"c": "source.add", "source": {"id": "p1", "name": "A", "kind": "phone", "phone": "zed"}});
        let scene = show.program.clone();
        let live = serde_json::json!({"c": "background.set", "mode": "live", "source": "p1", "scene": scene});
        for command in [source, live] {
            show.apply(serde_json::from_value(command).unwrap()).unwrap();
        }
        let mut online: Vec<String> = (0..20).map(|n| format!("phone{n}")).collect();
        online.push("zed".into());
        let (wanted, on_air) = wanted_phones(&show, &online, true, &[]);
        assert_eq!((wanted.len(), wanted[0].as_str()), (MAX_PHONE_VIDEO, "zed"));
        assert_eq!(on_air, ["zed"]);
        // A phone past the limit gets a place when asked for, behind the one on air.
        assert!(!wanted.contains(&"phone19".to_string()));
        assert_eq!(wanted_phones(&show, &online, true, &["phone19".into()]).0[..2], ["zed", "phone19"]);
        // Once it has gone, its saved box holds no place.
        online.pop();
        assert!(!wanted_phones(&show, &online, true, &[]).0.contains(&"zed".to_string()));
    }
}
