//! Canopy's switch: whether its control connection is served, with which key, and the preview
//! pictures it asks for.

use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard};

use sd_core::protocol::AppInfo;
use sd_net::{ControlConfig, ControlServer, Hub, key};
use tokio::runtime::Runtime;

use crate::midi::Map;

/// The server while it is on; the drawing thread looks here for preview requests.
pub(crate) type Slot = Arc<Mutex<Option<ControlServer>>>;

#[derive(Clone, Debug, Default)]
pub struct Status {
    pub on: bool,
    /// Typed into Canopy to pair, with dashes; empty until first switched on.
    pub key: String,
    pub port: u16,
    pub clients: Vec<String>,
    pub error: String,
}

pub(crate) struct Control {
    hub: Hub,
    map: Arc<Map>,
    server: Slot,
    error: Mutex<String>,
    runtime: Runtime,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Control {
    pub(crate) fn new(hub: Hub, map: Arc<Map>, server: Slot) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().map_err(|e| e.to_string())?;
        let control = Control { hub, map, server, error: Mutex::default(), runtime };
        if lock(&control.map.settings).control_on {
            control.open();
        }
        Ok(control)
    }

    /// Turns the connection on or off and remembers which.
    pub(crate) fn set_on(&self, on: bool) {
        self.map.change(|s| s.control_on = on);
        if on {
            self.open();
        } else {
            self.close();
            lock(&self.error).clear();
        }
    }

    /// Every controller has to pair again.
    pub(crate) fn new_key(&self) {
        let k = key::new_key();
        self.map.change(|s| s.control_key = k.clone());
        if let Some(server) = lock(&self.server).as_ref() {
            let _ = server.set_key(&k);
        }
    }

    fn open(&self) {
        if lock(&self.server).is_some() {
            return;
        }
        if !key::is_key(&lock(&self.map.settings).control_key) {
            self.new_key();
        }
        let (k, port) = {
            let s = lock(&self.map.settings);
            (s.control_key.clone(), s.control_port)
        };
        let info = AppInfo {
            app: "screen-display".into(),
            name: "Screen Display".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            platform: if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS }.into(),
            computer: gethostname::gethostname().to_string_lossy().trim_end_matches(".local").to_string(),
        };
        let cfg = ControlConfig { port, ..ControlConfig::new(k, info) };
        let started = self.runtime.block_on(ControlServer::start(cfg, self.hub.clone()));
        let mut error = lock(&self.error);
        match started {
            Ok(server) => {
                *lock(&self.server) = Some(server);
                error.clear();
            }
            Err(e) => *error = format!("{e}. Is another copy of Screen Display running?"),
        }
    }

    pub(crate) fn close(&self) {
        let server = lock(&self.server).take();
        if let Some(server) = server {
            self.runtime.block_on(server.stop());
        }
    }

    pub(crate) fn report(&self, json: &str) {
        if let (Some(server), Ok(report)) = (lock(&self.server).as_ref(), serde_json::from_str(json)) {
            server.report(report);
        }
    }

    pub(crate) fn requests(&self) -> Vec<String> {
        lock(&self.server).as_ref().map(|s| s.take_requests().iter().map(ToString::to_string).collect()).unwrap_or_default()
    }

    pub(crate) fn status(&self) -> Status {
        let s = lock(&self.map.settings);
        let (on, k, port) = (s.control_on, s.control_key.clone(), s.control_port);
        drop(s);
        let clients = lock(&self.server).as_ref().map(|s| s.clients()).unwrap_or_default();
        let named = |c: sd_net::Client| format!("{} ({})", if c.name.is_empty() { c.app } else { c.name }, c.ip);
        Status { on, key: key::format(&k), port, clients: clients.into_iter().map(named).collect(), error: lock(&self.error).clone() }
    }
}

/// A frame as read back for a preview: its bytes, bytes a row, size, and the width asked for.
pub(crate) type ReadBack = (Vec<u8>, u32, u32, u32, u32);

/// Shrinks and compresses preview frames on a thread of its own, so the outputs never wait.
pub(crate) fn previewer(server: Slot) -> SyncSender<ReadBack> {
    let (tx, rx) = sync_channel::<ReadBack>(1);
    std::thread::spawn(move || {
        for (bytes, stride, w, h, width) in rx {
            let full = image::RgbImage::from_fn(w, h, |i, j| {
                let at = (j * stride + i * 4) as usize;
                image::Rgb([bytes[at], bytes[at + 1], bytes[at + 2]])
            });
            let height = (width * h / w.max(1)).max(1);
            let small = image::imageops::thumbnail(&full, width, height);
            let mut jpeg = Vec::new();
            let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 70);
            if small.write_with_encoder(encoder).is_ok()
                && let Some(server) = lock(&server).as_ref()
            {
                server.send_preview(&jpeg, width, height);
            }
        }
    });
    tx
}
