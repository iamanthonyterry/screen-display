//! NDI in and out, through NDI's own runtime library, loaded when first needed.
//!
//! Nothing here links NDI at build time: the app starts and runs without NDI, and NDI shows as
//! not available until its runtime is found. NDI® is a registered trademark of Vizrt NDI AB; the
//! app carries NDI's license terms (2026-12-28 release choices).
//!
//! The runtime is looked for, in order: `SD_NDI_LIB` (a full path), `NDI_RUNTIME_DIR_V6` and
//! `NDI_RUNTIME_DIR_V5` (folders, as NDI's installers set them on Windows), next to the app, then
//! the usual install places.

mod ffi;

use std::ffi::{CStr, CString};
use std::path::PathBuf;
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::Duration;

use sd_core::frame::LatestFrame;
use sd_core::{PixelLayout, VideoFrame};
use thiserror::Error;

#[derive(Clone, Debug, Error)]
pub enum NdiError {
    #[error("NDI is not installed on this computer (install the NDI runtime or NDI Tools, or set SD_NDI_LIB); looked in {0}")]
    NotFound(String),
    #[error("NDI does not support this computer's processor")]
    UnsupportedCpu,
    #[error("NDI could not start: {0}")]
    Failed(String),
}

/// The loaded NDI runtime. One per process; get it with [`Ndi::get`].
pub struct Ndi {
    api: ffi::Api,
    pub path: PathBuf,
}

static NDI: OnceLock<Result<Arc<Ndi>, NdiError>> = OnceLock::new();

fn candidates() -> Vec<PathBuf> {
    let file = if cfg!(target_os = "windows") {
        "Processing.NDI.Lib.x64.dll"
    } else if cfg!(target_os = "macos") {
        "libndi.dylib"
    } else {
        "libndi.so.6"
    };
    let mut out = Vec::new();
    if let Some(p) = std::env::var_os("SD_NDI_LIB") {
        out.push(PathBuf::from(p));
    }
    for var in ["NDI_RUNTIME_DIR_V6", "NDI_RUNTIME_DIR_V5"] {
        if let Some(d) = std::env::var_os(var) {
            out.push(PathBuf::from(d).join(file));
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        out.push(dir.join(file));
        // inside a Mac app: Contents/MacOS/app -> Contents/Frameworks
        out.push(dir.join("../Frameworks").join(file));
    }
    if cfg!(target_os = "macos") {
        out.push("/Library/NDI SDK for Apple/lib/macOS/libndi.dylib".into());
        out.push("/usr/local/lib/libndi.dylib".into());
        out.push("/opt/homebrew/lib/libndi.dylib".into());
    } else if cfg!(target_os = "windows") {
        out.push(r"C:\Program Files\NDI\NDI 6 Runtime\v6\Processing.NDI.Lib.x64.dll".into());
        out.push(r"C:\Program Files\NDI\NDI 6 Tools\Runtime\Processing.NDI.Lib.x64.dll".into());
    } else {
        out.push("libndi.so.6".into());
        out.push("libndi.so.5".into());
        out.push("/usr/lib/libndi.so".into());
        out.push("/usr/local/lib/libndi.so".into());
    }
    out
}

impl Ndi {
    /// Loads and starts NDI once. Later calls return the same result.
    pub fn get() -> Result<Arc<Ndi>, NdiError> {
        NDI.get_or_init(|| {
            let mut tried = Vec::new();
            for path in candidates() {
                // Safety: loading NDI's own library, which has no load-time side effects beyond
                // its exports; its functions are only called through the checked table below.
                match unsafe { ffi::Api::load(&path) } {
                    Ok(api) => {
                        if !unsafe { (api.is_supported_cpu)() } {
                            return Err(NdiError::UnsupportedCpu);
                        }
                        if !unsafe { (api.initialize)() } {
                            return Err(NdiError::Failed("NDIlib_initialize returned false".into()));
                        }
                        return Ok(Arc::new(Ndi { api, path }));
                    }
                    Err(e) => tried.push(format!("{}: {e}", path.display())),
                }
            }
            Err(NdiError::NotFound(format!("{} places", tried.len())))
        })
        .clone()
    }

    pub fn version(&self) -> String {
        let p = unsafe { (self.api.version)() };
        if p.is_null() { String::new() } else { unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned() }
    }

    /// The NDI sources on the network after waiting up to `wait` for them to appear.
    pub fn sources(self: &Arc<Self>, wait: Duration) -> Vec<String> {
        let create = ffi::FindCreate { show_local_sources: true, p_groups: std::ptr::null(), p_extra_ips: std::ptr::null() };
        let finder = unsafe { (self.api.find_create_v2)(&create) };
        if finder.is_null() {
            return Vec::new();
        }
        let deadline = std::time::Instant::now() + wait;
        let mut names: Vec<String> = loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            unsafe { (self.api.find_wait_for_sources)(finder, left.as_millis().min(1000) as u32) };
            let mut n = 0u32;
            let list = unsafe { (self.api.find_get_current_sources)(finder, &mut n) };
            let names = (0..n as usize)
                .filter_map(|i| {
                    let s = unsafe { &*list.add(i) };
                    (!s.p_ndi_name.is_null()).then(|| unsafe { CStr::from_ptr(s.p_ndi_name) }.to_string_lossy().into_owned())
                })
                .collect();
            if std::time::Instant::now() >= deadline {
                break names;
            }
        };
        unsafe { (self.api.find_destroy)(finder) };
        names.sort();
        names
    }
}

/// Receives one NDI source on its own thread and keeps its newest frame.
pub struct Receiver {
    frames: LatestFrame,
    stop: Arc<std::sync::atomic::AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

struct Ptr(*mut std::ffi::c_void);
// Safety: NDI instances may be used from any one thread at a time; each lives on one thread here.
unsafe impl Send for Ptr {}

impl Receiver {
    /// Connects to the NDI source with this full name ("COMPUTER (Name)").
    pub fn connect(ndi: Arc<Ndi>, source: &str, recv_name: &str) -> Result<Self, NdiError> {
        let name = CString::new(source).map_err(|_| NdiError::Failed("bad source name".into()))?;
        let rname = CString::new(recv_name).map_err(|_| NdiError::Failed("bad receiver name".into()))?;
        let create = ffi::RecvCreateV3 {
            source_to_connect_to: ffi::Source { p_ndi_name: name.as_ptr(), p_url_address: std::ptr::null() },
            color_format: ffi::RECV_COLOR_RGBX_RGBA,
            bandwidth: ffi::RECV_BANDWIDTH_HIGHEST,
            allow_video_fields: false,
            p_ndi_recv_name: rname.as_ptr(),
        };
        let recv = unsafe { (ndi.api.recv_create_v3)(&create) };
        if recv.is_null() {
            return Err(NdiError::Failed(format!("could not receive {source}")));
        }
        let recv = Ptr(recv);
        let frames = LatestFrame::default();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (f, st) = (frames.clone(), stop.clone());
        let thread = std::thread::Builder::new()
            .name("ndi-receive".into())
            .spawn(move || {
                let recv = recv;
                while !st.load(std::sync::atomic::Ordering::Relaxed) {
                    let mut v = ffi::VideoFrameV2::default();
                    let kind = unsafe { (ndi.api.recv_capture_v2)(recv.0, &mut v, std::ptr::null_mut(), std::ptr::null_mut(), 100) };
                    if kind != ffi::FRAME_TYPE_VIDEO {
                        continue;
                    }
                    if !v.p_data.is_null() && v.xres > 0 && v.yres > 0 && v.line_stride_in_bytes >= v.xres * 4 {
                        let layout = if v.four_cc == ffi::FOURCC_BGRA || v.four_cc == ffi::FOURCC_BGRX {
                            PixelLayout::Bgra
                        } else {
                            PixelLayout::Rgba
                        };
                        let len = v.line_stride_in_bytes as usize * v.yres as usize;
                        let bytes: Arc<[u8]> = unsafe { std::slice::from_raw_parts(v.p_data, len) }.into();
                        if let Some(frame) = VideoFrame::new(v.xres as u32, v.yres as u32, layout, v.line_stride_in_bytes as u32, bytes) {
                            f.put(frame);
                        }
                    }
                    unsafe { (ndi.api.recv_free_video_v2)(recv.0, &v) };
                }
                unsafe { (ndi.api.recv_destroy)(recv.0) };
            })
            .map_err(|e| NdiError::Failed(e.to_string()))?;
        Ok(Receiver { frames, stop, thread: Some(thread) })
    }

    pub fn frames(&self) -> &LatestFrame {
        &self.frames
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// What a sender is handed: one frame from an output readback.
pub struct OutFrame {
    pub width: u32,
    pub height: u32,
    /// UYVY (from the GPU packer) or premultiplied RGBA.
    pub uyvy: bool,
    pub stride: u32,
    pub data: Vec<u8>,
    pub fps: u32,
}

/// Sends an output as an NDI source, on its own thread. If the thread is still sending the last
/// frame when a new one comes, the new one is dropped and counted, never queued.
pub struct Sender {
    tx: Option<SyncSender<OutFrame>>,
    thread: Option<JoinHandle<()>>,
    dropped: Arc<std::sync::atomic::AtomicU64>,
    sent: Arc<std::sync::atomic::AtomicU64>,
}

impl Sender {
    pub fn new(ndi: Arc<Ndi>, name: &str) -> Result<Self, NdiError> {
        let cname = CString::new(name).map_err(|_| NdiError::Failed("bad sender name".into()))?;
        let create = ffi::SendCreate { p_ndi_name: cname.as_ptr(), p_groups: std::ptr::null(), clock_video: false, clock_audio: false };
        let send = unsafe { (ndi.api.send_create)(&create) };
        if send.is_null() {
            return Err(NdiError::Failed(format!("could not send as {name}")));
        }
        let send = Ptr(send);
        let (tx, rx) = mpsc::sync_channel::<OutFrame>(1);
        let sent = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let s2 = sent.clone();
        let thread = std::thread::Builder::new()
            .name("ndi-send".into())
            .spawn(move || {
                let send = send;
                let _name = cname;
                for mut f in rx {
                    if !f.uyvy {
                        unpremultiply(&mut f.data);
                    }
                    let v = ffi::VideoFrameV2 {
                        xres: f.width as i32,
                        yres: f.height as i32,
                        four_cc: if f.uyvy { ffi::FOURCC_UYVY } else { ffi::FOURCC_RGBA },
                        frame_rate_n: f.fps.max(1) as i32,
                        frame_rate_d: 1,
                        picture_aspect_ratio: f.width as f32 / f.height as f32,
                        frame_format_type: ffi::FRAME_FORMAT_PROGRESSIVE,
                        timecode: ffi::SEND_TIMECODE_SYNTHESIZE,
                        p_data: f.data.as_mut_ptr(),
                        line_stride_in_bytes: f.stride as i32,
                        p_metadata: std::ptr::null(),
                        timestamp: 0,
                    };
                    // Synchronous: returns once NDI is done with the bytes.
                    unsafe { (ndi.api.send_send_video_v2)(send.0, &v) };
                    s2.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                unsafe { (ndi.api.send_destroy)(send.0) };
            })
            .map_err(|e| NdiError::Failed(e.to_string()))?;
        Ok(Sender { tx: Some(tx), thread: Some(thread), dropped: Default::default(), sent })
    }

    /// Hands a frame to the sender thread; returns false if it was busy and the frame dropped.
    pub fn send(&self, f: OutFrame) -> bool {
        match self.tx.as_ref().map(|t| t.try_send(f)) {
            Some(Ok(())) => true,
            Some(Err(TrySendError::Full(_))) | Some(Err(TrySendError::Disconnected(_))) | None => {
                self.dropped.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                false
            }
        }
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn sent(&self) -> u64 {
        self.sent.load(std::sync::atomic::Ordering::Relaxed)
    }
}

impl Drop for Sender {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// NDI's RGBA is straight alpha; the compositor's is premultiplied.
pub fn unpremultiply(px: &mut [u8]) {
    for p in px.as_chunks_mut::<4>().0 {
        let a = p[3] as u32;
        if a != 0 && a != 255 {
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpremultiply_restores_straight_color() {
        let mut px = [64, 0, 32, 128, 10, 20, 30, 255, 0, 0, 0, 0];
        unpremultiply(&mut px);
        assert_eq!(px, [128, 0, 64, 128, 10, 20, 30, 255, 0, 0, 0, 0]);
    }

    #[test]
    fn loading_without_ndi_reports_not_found_or_works() {
        match Ndi::get() {
            Ok(n) => eprintln!("NDI {} at {}", n.version(), n.path.display()),
            Err(NdiError::NotFound(_)) | Err(NdiError::UnsupportedCpu) => {}
            Err(e) => panic!("{e}"),
        }
    }
}
