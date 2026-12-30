use std::path::PathBuf;
use std::sync::OnceLock;

use objc2::msg_send;
use objc2::rc::{Allocated, Retained, autoreleasepool};
use objc2::runtime::{AnyClass, AnyObject};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use objc2_metal::{MTLCommandBuffer, MTLCommandQueue};
use wgpu::hal::api::Metal;

/// The app's own copy, or the one `SD_SYPHON` names (the framework's binary).
fn framework() -> Option<PathBuf> {
    std::env::var_os("SD_SYPHON")
        .map(PathBuf::from)
        .or_else(|| Some(std::env::current_exe().ok()?.parent()?.join("../Frameworks/Syphon.framework/Syphon")))
        .filter(|p| p.exists())
}

fn server_class() -> Result<&'static AnyClass, String> {
    static LOADED: OnceLock<Result<(), String>> = OnceLock::new();
    LOADED
        .get_or_init(|| {
            let path = framework().ok_or("Syphon.framework isn't in this build")?;
            // SAFETY: Syphon's framework only registers its classes when loaded.
            let library = unsafe { libloading::Library::new(path) }.map_err(|e| format!("Syphon could not be loaded: {e}"))?;
            // Its classes stay registered, so it is never unloaded.
            std::mem::forget(library);
            Ok(())
        })
        .clone()?;
    AnyClass::get(c"SyphonMetalServer").ok_or_else(|| "Syphon has no Metal server".into())
}

/// A Syphon source that other apps can pick by name.
pub struct Server(Retained<AnyObject>);

impl Server {
    pub fn new(device: &wgpu::Device, name: &str) -> Result<Self, String> {
        let class = server_class()?;
        // SAFETY: the device is only borrowed, and Syphon retains what it keeps.
        let device = unsafe { device.as_hal::<Metal>() }.ok_or("Syphon needs Metal")?;
        let name = NSString::from_str(name);
        // SAFETY: SyphonMetalServer's documented initializer, with its argument types.
        let server: Option<Retained<AnyObject>> = unsafe {
            let new: Allocated<AnyObject> = msg_send![class, alloc];
            msg_send![new, initWithName: &*name, device: &**device.raw_device(), options: None::<&AnyObject>]
        };
        server.map(Server).ok_or_else(|| "Syphon could not start".into())
    }

    /// Sends the texture. Call it after the drawing was submitted to the same queue, which keeps
    /// the two in order on the graphics card.
    pub fn publish(&self, queue: &wgpu::Queue, texture: &wgpu::Texture) {
        // SAFETY: both are only read, for the length of this call.
        let (Some(queue), Some(raw)) = (unsafe { queue.as_hal::<Metal>() }, unsafe { texture.as_hal::<Metal>() }) else { return };
        let region = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(texture.width().into(), texture.height().into()));
        autoreleasepool(|_| {
            let Some(commands) = queue.as_raw().commandBuffer() else { return };
            // SAFETY: SyphonMetalServer's documented method, with its argument types. Flipped,
            // because our rows run top down and Syphon's run bottom up.
            unsafe {
                let _: () = msg_send![&self.0, publishFrameTexture: raw.raw_handle(), onCommandBuffer: &*commands, imageRegion: region, flipped: true];
            }
            commands.commit();
        });
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        // SAFETY: SyphonMetalServer's `stop` takes nothing; it tells clients the source is gone.
        unsafe {
            let _: () = msg_send![&self.0, stop];
        }
    }
}
