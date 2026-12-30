//! Live video sources: cameras on the Mac and Windows, and a moving test pattern.
//!
//! Each source runs on its own thread and keeps only its newest frame in a [`LatestFrame`], so a
//! slow output never makes a camera queue up old frames.
//!
//! This first version reads cameras through nokhwa (AVFoundation on the Mac, Media Foundation on
//! Windows) and converts each frame to RGBA on the CPU. Handing the camera's own GPU surfaces
//! straight to the compositor (IOSurface and D3D11 shared textures) comes after the speed
//! numbers from real Macs and PCs.

#[cfg(all(feature = "camera", any(target_os = "macos", target_os = "windows")))]
mod camera;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use sd_core::frame::LatestFrame;
use sd_core::{PixelLayout, VideoFrame};
use thiserror::Error;

#[derive(Clone, Debug, Error)]
pub enum MediaError {
    #[error("cameras aren't available in this build on this computer")]
    NoCameraSupport,
    #[error("no camera matches \"{0}\"")]
    NoSuchCamera(String),
    #[error("the camera could not start: {0}")]
    Camera(String),
}

/// A camera this computer can see.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CameraInfo {
    /// The name to put in a show's camera source (`SourceKind::Camera { device }`).
    pub name: String,
    pub index: u32,
}

/// The cameras on this computer, empty where cameras aren't supported.
pub fn cameras() -> Vec<CameraInfo> {
    #[cfg(all(feature = "camera", any(target_os = "macos", target_os = "windows")))]
    {
        camera::list()
    }
    #[cfg(not(all(feature = "camera", any(target_os = "macos", target_os = "windows"))))]
    {
        Vec::new()
    }
}

/// A running source. Dropping it stops the thread.
pub struct LiveSource {
    frames: LatestFrame,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    pub description: String,
}

impl LiveSource {
    pub fn frames(&self) -> &LatestFrame {
        &self.frames
    }

    fn spawn(description: String, name: &str, run: impl FnOnce(LatestFrame, Arc<AtomicBool>) + Send + 'static) -> Self {
        let frames = LatestFrame::default();
        let stop = Arc::new(AtomicBool::new(false));
        let (f, s) = (frames.clone(), stop.clone());
        let thread = std::thread::Builder::new().name(name.into()).spawn(move || run(f, s)).ok();
        LiveSource { frames, stop, thread, description }
    }

    /// A moving pattern of color bars with a sweeping line, to stand in for a camera.
    pub fn test_pattern(width: u32, height: u32, fps: u32) -> Self {
        let (w, h, fps) = (width.max(16), height.max(16), fps.clamp(1, 120));
        Self::spawn(format!("test pattern {w}x{h} at {fps} fps"), "test-pattern", move |frames, stop| {
            let start = Instant::now();
            let period = Duration::from_secs_f64(1.0 / fps as f64);
            let mut next = Instant::now();
            let mut n = 0u64;
            while !stop.load(Ordering::Relaxed) {
                frames.put(test_pattern_frame(w, h, n));
                n += 1;
                next += period;
                let now = Instant::now();
                if next > now {
                    std::thread::sleep(next - now);
                } else {
                    next = now;
                }
                let _ = start;
            }
        })
    }

    /// Opens a camera by its name (or part of it), or its number; an empty name opens the first.
    pub fn camera(device: &str, width: u32, height: u32, fps: u32) -> Result<Self, MediaError> {
        #[cfg(all(feature = "camera", any(target_os = "macos", target_os = "windows")))]
        {
            camera::open(device, width, height, fps)
        }
        #[cfg(not(all(feature = "camera", any(target_os = "macos", target_os = "windows"))))]
        {
            let _ = (device, width, height, fps);
            Err(MediaError::NoCameraSupport)
        }
    }
}

impl Drop for LiveSource {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            // A camera that stops sending leaves its thread waiting for good, so don't wait with it.
            let deadline = Instant::now() + Duration::from_secs(1);
            while !t.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            if t.is_finished() {
                let _ = t.join();
            }
        }
    }
}

const BARS: [[u8; 3]; 7] = [[191, 191, 191], [191, 191, 0], [0, 191, 191], [0, 191, 0], [191, 0, 191], [191, 0, 0], [0, 0, 191]];

/// One frame of the test pattern: BT.709 75% bars, in BGRA like most cameras, with a white line
/// that moves one step a frame so dropped frames show.
pub fn test_pattern_frame(width: u32, height: u32, n: u64) -> VideoFrame {
    let (w, h) = (width as usize, height as usize);
    let mut px = vec![0u8; w * h * 4];
    let line = (n as usize * 4) % w;
    for (y, row) in px.chunks_exact_mut(w * 4).enumerate() {
        for (x, p) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let [r, g, b] = if x.abs_diff(line) < 2 {
                [255, 255, 255]
            } else if y > h * 3 / 4 {
                let v = (x * 255 / w.max(1)) as u8;
                [v, v, v]
            } else {
                BARS[x * 7 / w]
            };
            *p = [b, g, r, 255];
        }
    }
    VideoFrame::new(width, height, PixelLayout::Bgra, width * 4, px).expect("sizes match")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pattern_has_bars_and_a_moving_line() {
        let f = test_pattern_frame(140, 40, 0);
        assert_eq!(f.layout, PixelLayout::Bgra);
        let at = |f: &VideoFrame, x: usize, y: usize| {
            let i = y * f.stride as usize + x * 4;
            [f.data[i], f.data[i + 1], f.data[i + 2], f.data[i + 3]]
        };
        assert_eq!(at(&f, 30, 5), [0, 191, 191, 255]); // yellow, as BGRA
        assert_eq!(at(&f, 0, 5), [255, 255, 255, 255]); // the line, at the left on frame 0
        let f2 = test_pattern_frame(140, 40, 10);
        assert_eq!(at(&f2, 40, 5), [255, 255, 255, 255]);
    }

    #[test]
    fn a_running_pattern_keeps_only_the_newest_frame() {
        let src = LiveSource::test_pattern(64, 36, 60);
        let t = Instant::now();
        while src.frames().get().is_none_or(|(n, _)| n < 3) {
            assert!(t.elapsed() < Duration::from_secs(5), "no frames");
            std::thread::sleep(Duration::from_millis(5));
        }
        let (n, f) = src.frames().get().unwrap();
        assert!(n >= 3);
        assert_eq!((f.width, f.height), (64, 36));
    }

    #[test]
    fn cameras_are_unavailable_or_listed() {
        let list = cameras();
        if list.is_empty() {
            assert!(LiveSource::camera("", 1280, 720, 30).is_err());
        }
    }
}

#[cfg(test)]
mod drop_tests {
    use super::*;

    #[test]
    fn dropping_a_stuck_source_returns() {
        let src = LiveSource::spawn(String::new(), "stuck", |_, _| std::thread::sleep(Duration::from_secs(60)));
        let start = Instant::now();
        drop(src);
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
