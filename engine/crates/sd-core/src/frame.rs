//! A frame of live video as it arrives from a camera or NDI, on its way to the GPU.

use std::sync::Arc;
use std::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelLayout {
    /// 8 bits each, red first. Alpha is used as given (NDI with transparency).
    Rgba,
    /// 8 bits each, blue first: what Macs and Windows cameras most often give.
    Bgra,
}

#[derive(Clone, Debug)]
pub struct VideoFrame {
    pub width: u32,
    pub height: u32,
    pub layout: PixelLayout,
    /// Bytes from one row to the next (at least width * 4).
    pub stride: u32,
    pub data: Arc<[u8]>,
    /// When the frame reached this computer, for measuring delay.
    pub arrived: Instant,
}

impl VideoFrame {
    /// A frame from tightly packed rows. Returns None when the bytes don't match the size.
    pub fn new(width: u32, height: u32, layout: PixelLayout, stride: u32, data: impl Into<Arc<[u8]>>) -> Option<Self> {
        let data = data.into();
        let need = (stride as usize).checked_mul(height as usize)?;
        (width > 0 && height > 0 && stride >= width * 4 && data.len() >= need).then(|| VideoFrame {
            width,
            height,
            layout,
            stride,
            data,
            arrived: Instant::now(),
        })
    }
}

/// The newest frame from a source. Whoever draws takes the newest and older ones are dropped,
/// so a slow output never builds up a queue of old frames.
#[derive(Clone, Default)]
pub struct LatestFrame {
    slot: Arc<std::sync::Mutex<Option<(u64, VideoFrame)>>>,
}

impl LatestFrame {
    pub fn put(&self, f: VideoFrame) {
        let mut s = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        let n = s.as_ref().map_or(1, |(n, _)| n + 1);
        *s = Some((n, f));
    }

    /// The newest frame and its number, which goes up by one with every frame put.
    pub fn get(&self) -> Option<(u64, VideoFrame)> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}
