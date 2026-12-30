//! The picture shared with other apps on this computer without copying it through memory:
//! Syphon on the Mac. (Spout, the Windows equivalent, is not built yet.)
//!
//! Syphon's framework is loaded when first used, as NDI's library is, so the engine builds and
//! runs without it.

#[cfg(target_vendor = "apple")]
mod syphon;

#[cfg(target_vendor = "apple")]
pub use syphon::Server;

#[cfg(not(target_vendor = "apple"))]
pub struct Server;

#[cfg(not(target_vendor = "apple"))]
impl Server {
    pub fn new(_device: &wgpu::Device, _name: &str) -> Result<Self, String> {
        Err("Syphon is only on the Mac".into())
    }

    pub fn publish(&self, _queue: &wgpu::Queue, _texture: &wgpu::Texture) {}
}
