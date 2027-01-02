//! The web remote's switch: whether it is served, at which address and behind which PIN.

use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard};

use sd_core::layer::Rect;
use sd_core::pens::PENS;
use sd_net::{Hub, Page, RemoteConfig, RemoteServer};
use sd_store::PinHash;
use tokio::runtime::Runtime;

use crate::midi::Map;

/// The longest side of the picture sent to a phone or iPad.
const PICTURE_SIDE: u32 = 1280;

/// A frame as read back: its bytes, bytes a row, and the drawing area to cut out of it.
type ReadBack = (Vec<u8>, u32, Rect);

/// Cuts the drawing area out of each frame and compresses it, on a thread of its own so the
/// outputs never wait. It ends when the sender is dropped.
pub(crate) fn encoder(hub: Hub) -> SyncSender<ReadBack> {
    let (tx, rx) = sync_channel::<ReadBack>(1);
    std::thread::spawn(move || {
        let mut last = image::RgbImage::default();
        for (bytes, stride, area) in rx {
            let (x, y, w, h) = (area.x.round() as u32, area.y.round() as u32, area.w.round() as u32, area.h.round() as u32);
            let cut = image::RgbImage::from_fn(w, h, |i, j| {
                let at = ((y + j) * stride + (x + i) * 4) as usize;
                image::Rgb([bytes[at], bytes[at + 1], bytes[at + 2]])
            });
            // A still picture is sent once.
            if cut == last && hub.pictures().borrow().is_some() {
                continue;
            }
            let scale = f64::from(PICTURE_SIDE) / f64::from(w.max(h));
            let small =
                (scale < 1.0).then(|| image::imageops::thumbnail(&cut, (f64::from(w) * scale) as u32, (f64::from(h) * scale) as u32));
            let mut jpeg = Vec::new();
            let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 70);
            if small.as_ref().unwrap_or(&cut).write_with_encoder(encoder).is_ok() {
                hub.put_picture(Some(jpeg.into()));
            }
            last = cut;
        }
    });
    tx
}

#[derive(Clone, Debug, Default)]
pub struct Status {
    pub on: bool,
    /// The addresses to open on the phone or iPad.
    pub urls: Vec<String>,
    pub viewers: u32,
    /// Empty when the PIN was set earlier: only its hash is kept.
    pub pin: String,
    pub error: String,
}

/// The page's tools, by 1.x's ids.
const TOOLS: [&str; 8] = ["custom", "size", "undo", "clear", "hide", "penOnly", "fullscreen", "hideBar"];

/// What can be set up about notices, NDI and the web remote.
#[derive(Clone, Debug, PartialEq)]
pub struct Options {
    /// Whether the app shows its on-screen notices.
    pub notify: bool,
    pub port: u16,
    pub notes_side: String,
    pub web_pens: Vec<usize>,
    pub web_tools: Vec<String>,
    pub ndi_name: String,
    pub ndi_clean: bool,
}

#[derive(Default)]
struct Live {
    server: Option<RemoteServer>,
    error: String,
}

pub(crate) struct Remote {
    hub: Hub,
    /// Holds the settings, shared with MIDI.
    map: Arc<Map>,
    pin: Arc<Mutex<String>>,
    page: Arc<Mutex<Page>>,
    live: Mutex<Live>,
    runtime: Runtime,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Six random digits, as 1.x makes them.
fn new_pin() -> String {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).expect("the system can make random numbers");
    format!("{:06}", u32::from_le_bytes(bytes) % 1_000_000)
}

impl Remote {
    pub(crate) fn new(hub: Hub, map: Arc<Map>) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().map_err(|e| e.to_string())?;
        let page = Arc::new(Mutex::new(page_of(&lock(&map.settings))));
        let remote = Remote { hub, map, pin: Arc::default(), page, live: Mutex::default(), runtime };
        if lock(&remote.map.settings).remote_on {
            remote.open();
        }
        Ok(remote)
    }

    /// Turns the remote on or off and remembers which.
    pub(crate) fn set_on(&self, on: bool) {
        self.map.change(|s| s.remote_on = on);
        if on {
            self.open();
        } else {
            self.close();
            lock(&self.live).error.clear();
        }
    }

    /// Takes a PIN of 4 to 8 digits, or makes one up when given none.
    pub(crate) fn set_pin(&self, pin: &str) {
        let pin = if pin.is_empty() { new_pin() } else { pin.to_string() };
        if !(4..=8).contains(&pin.len()) || !pin.bytes().all(|b| b.is_ascii_digit()) {
            lock(&self.live).error = "The PIN must be 4 to 8 digits".into();
            return;
        }
        let hash = PinHash::new(&pin);
        self.map.change(|s| s.remote_pin = Some(hash));
        *lock(&self.pin) = pin;
        lock(&self.live).error.clear();
    }

    pub(crate) fn options(&self) -> Options {
        let s = lock(&self.map.settings);
        Options {
            notify: s.notify,
            ndi_name: s.ndi_name.clone(),
            ndi_clean: s.ndi_clean,
            port: s.remote_port,
            notes_side: s.notes_side.clone(),
            web_pens: s.web_pens.clone().unwrap_or_else(|| (0..PENS.len()).collect()),
            web_tools: s.web_tools.clone().unwrap_or_else(|| TOOLS.map(String::from).to_vec()),
        }
    }

    /// Takes what is valid of `next`, remembers it, and tells connected devices.
    pub(crate) fn set_options(&self, next: Options) {
        let before = lock(&self.map.settings).remote_port;
        let port = if next.port >= 1024 { next.port } else { before };
        self.map.change(|s| {
            s.notify = next.notify;
            s.ndi_name = next.ndi_name.chars().filter(|c| !c.is_control()).take(60).collect::<String>().trim().to_string();
            s.ndi_clean = next.ndi_clean;
            s.remote_port = port;
            if ["left", "right", "top", "bottom"].contains(&next.notes_side.as_str()) {
                s.notes_side = next.notes_side;
            }
            let pens: Vec<usize> = (0..PENS.len()).filter(|p| next.web_pens.contains(p)).collect();
            // 1.x keeps at least one pen on the page.
            if !pens.is_empty() {
                s.web_pens = Some(pens);
            }
            s.web_tools = Some(TOOLS.into_iter().filter(|t| next.web_tools.iter().any(|n| n == t)).map(String::from).collect());
        });
        *lock(&self.page) = page_of(&lock(&self.map.settings));
        // A new port needs a new server; devices have to open the new address.
        if port != before && lock(&self.map.settings).remote_on {
            self.close();
            self.open();
        }
    }

    fn open(&self) {
        if lock(&self.live).server.is_some() {
            return;
        }
        if lock(&self.map.settings).remote_pin.is_none() {
            self.set_pin("");
        }
        let cfg = {
            let s = lock(&self.map.settings);
            let (map, pin) = (self.map.clone(), self.pin.clone());
            RemoteConfig {
                port: s.remote_port,
                page: self.page.clone(),
                check: Arc::new(move |given| {
                    let known = lock(&pin).clone();
                    if !known.is_empty() {
                        return given == known;
                    }
                    let hash = lock(&map.settings).remote_pin.clone();
                    hash.is_some_and(|h| h.matches(given))
                }),
            }
        };
        let port = cfg.port;
        let started = self.runtime.block_on(RemoteServer::start(cfg, self.hub.clone()));
        let mut live = lock(&self.live);
        match started {
            Ok(server) => {
                live.server = Some(server);
                live.error.clear();
            }
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                live.error = format!("Port {port} is in use. Is another copy of Screen Display running?");
            }
            Err(e) => live.error = format!("The remote could not start: {e}"),
        }
    }

    pub(crate) fn close(&self) {
        let server = lock(&self.live).server.take();
        if let Some(server) = server {
            self.runtime.block_on(server.stop());
        }
    }

    pub(crate) fn status(&self) -> Status {
        let on = lock(&self.map.settings).remote_on;
        let live = lock(&self.live);
        let mut status = Status { on, pin: lock(&self.pin).clone(), error: live.error.clone(), ..Status::default() };
        if let Some(server) = &live.server {
            status.viewers = server.viewers() as u32;
            status.urls = if_addrs::get_if_addrs()
                .unwrap_or_default()
                .into_iter()
                .filter(|i| !i.is_loopback() && i.ip().is_ipv4() && !i.is_link_local())
                .map(|i| format!("http://{}:{}", i.ip(), server.port()))
                .collect();
        }
        status
    }
}

fn page_of(s: &sd_store::Settings) -> Page {
    Page { pens: s.web_pens.clone(), tools: s.web_tools.clone(), notes_side: s.notes_side.clone() }
}
