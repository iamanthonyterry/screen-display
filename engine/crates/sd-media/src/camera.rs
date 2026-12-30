//! Cameras through nokhwa: AVFoundation on the Mac, Media Foundation on Windows.

use std::sync::atomic::Ordering;
use std::sync::mpsc;

use nokhwa::pixel_format::RgbAFormat;
use nokhwa::utils::{ApiBackend, CameraFormat, CameraIndex, FrameFormat, RequestedFormat, RequestedFormatType, Resolution};
use sd_core::{PixelLayout, VideoFrame};

use crate::{CameraInfo, LiveSource, MediaError};

fn ensure_permission() {
    #[cfg(target_os = "macos")]
    {
        if !nokhwa::nokhwa_check() {
            let (tx, rx) = mpsc::channel();
            nokhwa::nokhwa_initialize(move |ok| {
                let _ = tx.send(ok);
            });
            let _ = rx.recv_timeout(std::time::Duration::from_secs(30));
        }
    }
}

pub fn list() -> Vec<CameraInfo> {
    ensure_permission();
    nokhwa::query(ApiBackend::Auto)
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(i, c)| CameraInfo {
            name: c.human_name(),
            index: match c.index() {
                CameraIndex::Index(n) => *n,
                CameraIndex::String(_) => i as u32,
            },
        })
        .collect()
}

fn pick(device: &str) -> Result<CameraIndex, MediaError> {
    let list = list();
    let d = device.trim().to_lowercase();
    let found = if d.is_empty() {
        list.first()
    } else if let Ok(n) = d.parse::<u32>() {
        list.iter().find(|c| c.index == n)
    } else {
        list.iter().find(|c| c.name.to_lowercase() == d).or_else(|| list.iter().find(|c| c.name.to_lowercase().contains(&d)))
    };
    found.map(|c| CameraIndex::Index(c.index)).ok_or_else(|| MediaError::NoSuchCamera(device.into()))
}

pub fn open(device: &str, width: u32, height: u32, fps: u32) -> Result<LiveSource, MediaError> {
    let index = pick(device)?;
    let want = CameraFormat::new(Resolution::new(width, height), FrameFormat::MJPEG, fps);
    let (ready_tx, ready_rx) = mpsc::channel::<Result<String, MediaError>>();
    let src = LiveSource::spawn(String::new(), "camera", move |frames, stop| {
        // The camera is opened on its own thread: its handles aren't meant to move between threads.
        let request = RequestedFormat::new::<RgbAFormat>(RequestedFormatType::Closest(want));
        let mut cam = match nokhwa::Camera::new(index, request).and_then(|mut c| c.open_stream().map(|_| c)) {
            Ok(c) => c,
            Err(e) => {
                let _ = ready_tx.send(Err(MediaError::Camera(e.to_string())));
                return;
            }
        };
        let f = cam.camera_format();
        let _ = ready_tx.send(Ok(format!("{} {}x{} at {} fps", cam.info().human_name(), f.width(), f.height(), f.frame_rate())));
        let mut failures = 0;
        while !stop.load(Ordering::Relaxed) {
            match cam.frame().and_then(|b| b.decode_image::<RgbAFormat>()) {
                Ok(img) => {
                    failures = 0;
                    let (w, h) = img.dimensions();
                    if let Some(frame) = VideoFrame::new(w, h, PixelLayout::Rgba, w * 4, img.into_raw()) {
                        frames.put(frame);
                    }
                }
                Err(_) => {
                    failures += 1;
                    if failures > 100 {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        }
        let _ = cam.stop_stream();
    });
    match ready_rx.recv_timeout(std::time::Duration::from_secs(10)) {
        Ok(Ok(description)) => {
            let mut src = src;
            src.description = description;
            Ok(src)
        }
        Ok(Err(e)) => Err(e),
        Err(_) => Err(MediaError::Camera("the camera didn't answer".into())),
    }
}
