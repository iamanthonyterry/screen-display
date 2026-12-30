//! Cameras through nokhwa: AVFoundation on the Mac, Media Foundation on Windows.

use std::sync::atomic::Ordering;
use std::sync::mpsc;

use nokhwa::pixel_format::RgbAFormat;
use nokhwa::utils::{ApiBackend, CameraFormat, CameraIndex, FrameFormat, RequestedFormat, RequestedFormatType, Resolution};
use sd_core::{PixelLayout, VideoFrame};

use crate::{CameraInfo, LiveSource, MediaError};

/// Without access macOS opens the camera and then never delivers a frame.
fn ensure_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        if !nokhwa::nokhwa_check() {
            let (tx, rx) = mpsc::channel();
            nokhwa::nokhwa_initialize(move |ok| {
                let _ = tx.send(ok);
            });
            return rx.recv_timeout(std::time::Duration::from_secs(30)).unwrap_or(false);
        }
    }
    true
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
    if !ensure_permission() {
        return Err(MediaError::Camera("no permission to use the camera (System Settings, Privacy & Security, Camera)".into()));
    }
    let index = pick(device)?;
    let (ready_tx, ready_rx) = mpsc::channel::<Result<String, MediaError>>();
    let src = LiveSource::spawn(String::new(), "camera", move |frames, stop| {
        // The camera is opened on its own thread: its handles aren't meant to move between threads.
        // Mac cameras mostly offer only uncompressed formats, so try each before giving up.
        let open = |request| {
            let format = RequestedFormat::new::<RgbAFormat>(request);
            nokhwa::Camera::new(index.clone(), format).and_then(|mut c| c.open_stream().map(|_| c))
        };
        let closest = |f| RequestedFormatType::Closest(CameraFormat::new(Resolution::new(width, height), f, fps));
        let mut opened = open(closest(FrameFormat::MJPEG));
        for request in [closest(FrameFormat::NV12), closest(FrameFormat::YUYV), RequestedFormatType::None] {
            if opened.is_ok() {
                break;
            }
            opened = open(request);
        }
        let mut cam = match opened {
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
