//! The parts of NDI's C interface Screen Display uses, as NDI's SDK headers define them
//! (Processing.NDI.Lib.h, NDI SDK 5 and 6). Functions are found by name when the library loads.

#![allow(non_camel_case_types)]

use std::ffi::{c_char, c_void};
use std::path::Path;

pub type Instance = *mut c_void;

#[repr(C)]
pub struct Source {
    pub p_ndi_name: *const c_char,
    /// A union of p_url_address and p_ip_address in the header; both are a C string pointer.
    pub p_url_address: *const c_char,
}

#[repr(C)]
pub struct FindCreate {
    pub show_local_sources: bool,
    pub p_groups: *const c_char,
    pub p_extra_ips: *const c_char,
}

#[repr(C)]
pub struct RecvCreateV3 {
    pub source_to_connect_to: Source,
    pub color_format: i32,
    pub bandwidth: i32,
    pub allow_video_fields: bool,
    pub p_ndi_recv_name: *const c_char,
}

#[repr(C)]
pub struct SendCreate {
    pub p_ndi_name: *const c_char,
    pub p_groups: *const c_char,
    pub clock_video: bool,
    pub clock_audio: bool,
}

#[repr(C)]
pub struct VideoFrameV2 {
    pub xres: i32,
    pub yres: i32,
    pub four_cc: u32,
    pub frame_rate_n: i32,
    pub frame_rate_d: i32,
    pub picture_aspect_ratio: f32,
    pub frame_format_type: i32,
    pub timecode: i64,
    pub p_data: *mut u8,
    /// A union of line_stride_in_bytes and data_size_in_bytes in the header.
    pub line_stride_in_bytes: i32,
    pub p_metadata: *const c_char,
    pub timestamp: i64,
}

impl Default for VideoFrameV2 {
    fn default() -> Self {
        VideoFrameV2 {
            xres: 0,
            yres: 0,
            four_cc: 0,
            frame_rate_n: 30,
            frame_rate_d: 1,
            picture_aspect_ratio: 0.0,
            frame_format_type: FRAME_FORMAT_PROGRESSIVE,
            timecode: SEND_TIMECODE_SYNTHESIZE,
            p_data: std::ptr::null_mut(),
            line_stride_in_bytes: 0,
            p_metadata: std::ptr::null(),
            timestamp: 0,
        }
    }
}

const fn fourcc(s: &[u8; 4]) -> u32 {
    (s[0] as u32) | (s[1] as u32) << 8 | (s[2] as u32) << 16 | (s[3] as u32) << 24
}

pub const FOURCC_UYVY: u32 = fourcc(b"UYVY");
pub const FOURCC_RGBA: u32 = fourcc(b"RGBA");
pub const FOURCC_BGRA: u32 = fourcc(b"BGRA");
pub const FOURCC_BGRX: u32 = fourcc(b"BGRX");
pub const FRAME_FORMAT_PROGRESSIVE: i32 = 1;
pub const SEND_TIMECODE_SYNTHESIZE: i64 = i64::MAX;
pub const FRAME_TYPE_VIDEO: i32 = 1;
pub const RECV_COLOR_RGBX_RGBA: i32 = 2;
pub const RECV_BANDWIDTH_HIGHEST: i32 = 100;

pub struct Api {
    _lib: libloading::Library,
    pub version: unsafe extern "C" fn() -> *const c_char,
    pub is_supported_cpu: unsafe extern "C" fn() -> bool,
    pub initialize: unsafe extern "C" fn() -> bool,
    pub find_create_v2: unsafe extern "C" fn(*const FindCreate) -> Instance,
    pub find_destroy: unsafe extern "C" fn(Instance),
    pub find_wait_for_sources: unsafe extern "C" fn(Instance, u32) -> bool,
    pub find_get_current_sources: unsafe extern "C" fn(Instance, *mut u32) -> *const Source,
    pub recv_create_v3: unsafe extern "C" fn(*const RecvCreateV3) -> Instance,
    pub recv_destroy: unsafe extern "C" fn(Instance),
    pub recv_capture_v2: unsafe extern "C" fn(Instance, *mut VideoFrameV2, *mut c_void, *mut c_void, u32) -> i32,
    pub recv_free_video_v2: unsafe extern "C" fn(Instance, *const VideoFrameV2),
    pub send_create: unsafe extern "C" fn(*const SendCreate) -> Instance,
    pub send_destroy: unsafe extern "C" fn(Instance),
    pub send_send_video_v2: unsafe extern "C" fn(Instance, *const VideoFrameV2),
}

impl Api {
    /// # Safety
    /// Loads a native library and trusts that its exports have NDI's signatures.
    pub unsafe fn load(path: &Path) -> Result<Api, libloading::Error> {
        unsafe {
            let lib = libloading::Library::new(path)?;
            macro_rules! f {
                ($name:literal) => {
                    *lib.get(concat!($name, "\0").as_bytes())?
                };
            }
            Ok(Api {
                version: f!("NDIlib_version"),
                is_supported_cpu: f!("NDIlib_is_supported_CPU"),
                initialize: f!("NDIlib_initialize"),
                find_create_v2: f!("NDIlib_find_create_v2"),
                find_destroy: f!("NDIlib_find_destroy"),
                find_wait_for_sources: f!("NDIlib_find_wait_for_sources"),
                find_get_current_sources: f!("NDIlib_find_get_current_sources"),
                recv_create_v3: f!("NDIlib_recv_create_v3"),
                recv_destroy: f!("NDIlib_recv_destroy"),
                recv_capture_v2: f!("NDIlib_recv_capture_v2"),
                recv_free_video_v2: f!("NDIlib_recv_free_video_v2"),
                send_create: f!("NDIlib_send_create"),
                send_destroy: f!("NDIlib_send_destroy"),
                send_send_video_v2: f!("NDIlib_send_send_video_v2"),
                _lib: lib,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_matches_the_sdk() {
        // 64-bit layout from Processing.NDI.structs.h
        assert_eq!(std::mem::size_of::<VideoFrameV2>(), 72);
        assert_eq!(std::mem::offset_of!(VideoFrameV2, timecode), 32);
        assert_eq!(std::mem::offset_of!(VideoFrameV2, p_data), 40);
        assert_eq!(std::mem::offset_of!(VideoFrameV2, line_stride_in_bytes), 48);
        assert_eq!(std::mem::offset_of!(VideoFrameV2, timestamp), 64);
        assert_eq!(FOURCC_UYVY, 0x5956_5955);
        assert_eq!(std::mem::size_of::<SendCreate>(), 24);
    }
}
