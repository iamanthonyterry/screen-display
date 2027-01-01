//! Outputs: pictures the compositor draws into, and reading them back for NDI or a file.
//!
//! Reading back never waits on the GPU. Each output keeps a few buffers in turn: a frame is copied
//! into a free one, and is handed over by [`Output::collect`] once the GPU has finished with it.
//! If every buffer is still busy when a frame is drawn, that frame is not read back and is counted
//! as dropped, the way a busy NDI sender would skip it.

use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

use crate::{FORMAT, Gpu};

/// What a readback hands over.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    /// 8-bit RGBA, premultiplied: for files, previews and NDI with transparency.
    Rgba,
    /// UYVY 4:2:2, BT.709 limited range, packed on the GPU: half the bytes, for NDI without
    /// transparency. The phase 0 spike found this keeps 4K at 30 frames a second.
    Uyvy,
    /// Nothing read back: an output only shown on a screen.
    None,
}

const SLOTS: usize = 3;
const FREE: u8 = 0;
const COPYING: u8 = 1;
const MAPPING: u8 = 2;
const READY: u8 = 3;
const FAILED: u8 = 4;

struct Slot {
    buf: wgpu::Buffer,
    state: Arc<AtomicU8>,
    frame: u64,
    drawn_at: Instant,
}

/// A frame handed over by [`Output::collect`].
pub struct Frame<'a> {
    pub number: u64,
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    /// Row by row, `stride` bytes per row.
    pub bytes: &'a [u8],
    pub stride: u32,
    /// From drawing the frame to its bytes being ready here.
    pub latency: Duration,
}

pub struct Output {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    width: u32,
    height: u32,
    format: PixelFormat,
    stride: u32,
    packed: Option<(wgpu::Buffer, wgpu::BindGroup)>,
    slots: Vec<Slot>,
    next_frame: u64,
    /// The slot the last [`Output::encode_readback`] chose, waiting for [`Output::submitted`].
    pending: Option<usize>,
    dropped: u64,
}

fn align(n: u32, to: u32) -> u32 {
    n.div_ceil(to) * to
}

impl Output {
    pub(crate) fn new(gpu: &Gpu, pack_layout: &wgpu::BindGroupLayout, width: u32, height: u32, format: PixelFormat) -> Self {
        let d = &gpu.device;
        let texture = d.create_texture(&wgpu::TextureDescriptor {
            label: Some("output"),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let view = texture.create_view(&Default::default());
        // Copies to a buffer need rows in steps of 256 bytes.
        let stride = match format {
            PixelFormat::Rgba => align(width * 4, wgpu::COPY_BYTES_PER_ROW_ALIGNMENT),
            PixelFormat::Uyvy => width * 2,
            PixelFormat::None => 0,
        };
        let size = (stride * height) as u64;
        let packed = (format == PixelFormat::Uyvy).then(|| {
            let buf = d.create_buffer(&wgpu::BufferDescriptor {
                label: Some("uyvy"),
                size,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let group = d.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("pack"),
                layout: pack_layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                    wgpu::BindGroupEntry { binding: 1, resource: buf.as_entire_binding() },
                ],
            });
            (buf, group)
        });
        let slots = if format == PixelFormat::None {
            Vec::new()
        } else {
            (0..SLOTS)
                .map(|_| Slot {
                    buf: d.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("readback"),
                        size,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                    state: Arc::new(AtomicU8::new(FREE)),
                    frame: 0,
                    drawn_at: Instant::now(),
                })
                .collect()
        };
        Output { texture, view, width, height, format, stride, packed, slots, next_frame: 0, pending: None, dropped: 0 }
    }

    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn view(&self) -> &wgpu::TextureView {
        &self.view
    }

    pub fn texture(&self) -> &wgpu::Texture {
        &self.texture
    }

    pub fn format(&self) -> PixelFormat {
        self.format
    }

    /// Frames not read back because every buffer was still busy.
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub(crate) fn encode_readback(&mut self, pack: &wgpu::ComputePipeline, enc: &mut wgpu::CommandEncoder) {
        self.next_frame += 1;
        if self.format == PixelFormat::None {
            return;
        }
        let Some(i) = self.slots.iter().position(|s| s.state.load(Ordering::Acquire) == FREE) else {
            self.dropped += 1;
            return;
        };
        let slot = &mut self.slots[i];
        slot.state.store(COPYING, Ordering::Release);
        slot.frame = self.next_frame;
        slot.drawn_at = Instant::now();
        match &self.packed {
            Some((buf, group)) => {
                {
                    let mut pass =
                        enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("pack uyvy"), timestamp_writes: None });
                    pass.set_pipeline(pack);
                    pass.set_bind_group(0, group, &[]);
                    pass.dispatch_workgroups((self.width / 2).div_ceil(16), self.height.div_ceil(16), 1);
                }
                enc.copy_buffer_to_buffer(buf, 0, &slot.buf, 0, (self.stride * self.height) as u64);
            }
            None => enc.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &slot.buf,
                    layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(self.stride), rows_per_image: Some(self.height) },
                },
                wgpu::Extent3d { width: self.width, height: self.height, depth_or_array_layers: 1 },
            ),
        }
        self.pending = Some(i);
    }

    /// Call after the encoder holding this output's frame was submitted: starts mapping the copy.
    pub fn submitted(&mut self) {
        let Some(i) = self.pending.take() else { return };
        let slot = &self.slots[i];
        slot.state.store(MAPPING, Ordering::Release);
        let state = slot.state.clone();
        slot.buf.map_async(wgpu::MapMode::Read, .., move |r| {
            state.store(if r.is_ok() { READY } else { FAILED }, Ordering::Release);
        });
    }

    /// Hands every finished frame to `f`, oldest first, and frees its buffer. Poll the device
    /// first (`device.poll`) so finished copies are noticed.
    pub fn collect(&mut self, mut f: impl FnMut(Frame<'_>)) -> usize {
        let mut ready: Vec<usize> = (0..self.slots.len()).filter(|&i| self.slots[i].state.load(Ordering::Acquire) >= READY).collect();
        ready.sort_by_key(|&i| self.slots[i].frame);
        for &i in &ready {
            let slot = &self.slots[i];
            if slot.state.load(Ordering::Acquire) == READY {
                let Ok(view) = slot.buf.slice(..).get_mapped_range() else {
                    slot.state.store(FREE, Ordering::Release);
                    continue;
                };
                f(Frame {
                    number: slot.frame,
                    width: self.width,
                    height: self.height,
                    format: self.format,
                    bytes: &view,
                    stride: self.stride,
                    latency: slot.drawn_at.elapsed(),
                });
                drop(view);
                slot.buf.unmap();
            }
            slot.state.store(FREE, Ordering::Release);
        }
        ready.len()
    }

    /// Waits for every frame in flight and returns the newest, for tests and saving a picture.
    pub fn read_now(&mut self, gpu: &Gpu) -> Option<Vec<u8>> {
        // On a shared device another thread's poll can be the one running our callback, so wait for it.
        while self.slots.iter().any(|s| s.state.load(Ordering::Acquire) == MAPPING) {
            let _ = gpu.device.poll(wgpu::PollType::wait_indefinitely());
            std::thread::yield_now();
        }
        let mut last = None;
        let (w, stride, bpp) = (self.width as usize, self.stride as usize, if self.format == PixelFormat::Rgba { 4 } else { 2 });
        self.collect(|fr| {
            // drop the row padding
            let mut out = Vec::with_capacity(w * bpp * fr.height as usize);
            for row in fr.bytes.chunks(stride) {
                out.extend_from_slice(&row[..w * bpp]);
            }
            last = Some(out);
        });
        last
    }
}
