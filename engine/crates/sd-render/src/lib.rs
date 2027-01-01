//! The Screen Display compositor: draws a show's scenes on the GPU with wgpu, which uses Metal on
//! the Mac, Direct3D 12 on Windows and Vulkan elsewhere (tests run on a software Vulkan).
//!
//! One [`Compositor`] draws for every output. An [`Output`] is a picture of a fixed size that the
//! compositor draws into and that can be read back for NDI (packed to UYVY on the GPU) or saved.

pub mod fit;
pub mod ink_mesh;
mod output;
mod quiz;
mod words;

use std::collections::HashMap;
use std::sync::Arc;

use bytemuck::{Pod, Zeroable};
use sd_core::layer::{Background, Crop, Fit, LayerKind};
use sd_core::quiz::Phase;
use sd_core::{Blank, FRAME_H, FRAME_W, Rect, Scene, Show};
use thiserror::Error;
use wgpu::util::DeviceExt;

pub use output::{Frame, Output, PixelFormat};

/// Every picture the compositor draws is 8-bit RGBA, premultiplied, without the sRGB curve, so it
/// blends like the 1.x canvas did.
pub const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;
const STENCIL: wgpu::TextureFormat = wgpu::TextureFormat::Stencil8;
/// Strokes are drawn with 4x multisampling so their edges are smooth on air.
const INK_SAMPLES: u32 = 4;

#[derive(Debug, Error)]
pub enum RenderError {
    #[error("no graphics adapter: {0}")]
    NoAdapter(String),
    #[error("the graphics device could not start: {0}")]
    Device(String),
    #[error("reading the picture back failed: {0}")]
    Readback(String),
}

/// The graphics device, shared by the compositor and every output.
/// The quiz picture's name among the images; a colon can't be in a file's name.
const QUIZ: &str = "quiz:";

pub struct Gpu {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub info: wgpu::AdapterInfo,
    /// Kept so windows can be given surfaces on the same device.
    pub instance: wgpu::Instance,
    pub adapter: wgpu::Adapter,
}

impl Gpu {
    /// Opens the best adapter with no window, for outputs, tests and the speed test.
    pub fn headless() -> Result<Arc<Gpu>, RenderError> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            apply_limit_buckets: false,
        }))
        .map_err(|e| RenderError::NoAdapter(e.to_string()))?;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("screen-display"),
            required_limits: wgpu::Limits::default().using_resolution(adapter.limits()),
            ..Default::default()
        }))
        .map_err(|e| RenderError::Device(e.to_string()))?;
        Ok(Arc::new(Gpu { device, queue, info: adapter.get_info(), instance, adapter }))
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
struct QuadInstance {
    dest: [f32; 4],
    uv: [f32; 4],
    tint: [f32; 4],
    /// x: 1 when the picture is straight (not premultiplied) alpha, as live video is.
    opts: [f32; 4],
}

impl QuadInstance {
    fn new(dest: [f32; 4], uv: [f32; 4], tint: [f32; 4]) -> Self {
        QuadInstance { dest, uv, tint, opts: [0.0; 4] }
    }
}

/// A picture the compositor can draw: a loaded image, the join code, the ink surface, a scene.
struct Tex {
    texture: wgpu::Texture,
    view: wgpu::TextureView,
    group: wgpu::BindGroup,
    w: u32,
    h: u32,
}

/// Which picture a quad draws.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Src<'a> {
    White,
    Image(&'a str),
    Live(&'a str),
    Join,
    Quiz,
    Ink,
    Fade,
    Words(&'a sd_core::Layer),
}

struct QuadDraw<'a> {
    src: Src<'a>,
    inst: QuadInstance,
}

fn to_clip(r: Rect) -> [f32; 4] {
    [r.x / FRAME_W * 2.0 - 1.0, 1.0 - r.y / FRAME_H * 2.0, r.w / FRAME_W * 2.0, r.h / FRAME_H * 2.0]
}

type InkDraw = (std::ops::Range<u32>, i32, bool);

/// The newest frame of a live source, on the GPU.
struct LiveTex {
    tex: Tex,
    layout: sd_core::PixelLayout,
    /// The frame number last uploaded, so the same frame is never uploaded twice.
    number: u64,
}

pub struct Compositor {
    gpu: Arc<Gpu>,
    width: u32,
    height: u32,
    quad_pipeline: wgpu::RenderPipeline,
    ink_pipeline: wgpu::RenderPipeline,
    erase_pipeline: wgpu::RenderPipeline,
    pack_pipeline: wgpu::ComputePipeline,
    pack_layout: wgpu::BindGroupLayout,
    tex_layout: wgpu::BindGroupLayout,
    linear: wgpu::Sampler,
    nearest: wgpu::Sampler,
    white: Tex,
    images: HashMap<String, Tex>,
    words: words::Words,
    /// When the frame being drawn was started, so its clocks and timers agree.
    now: chrono::DateTime<chrono::Local>,
    live: HashMap<String, LiveTex>,
    join: Option<(String, Tex)>,
    quiz: sd_core::quiz::QuizView,
    ink: Tex,
    ink_ms: wgpu::TextureView,
    stencil: wgpu::TextureView,
    ink_group: wgpu::BindGroup,
    fade: Tex,
    ink_cache: ink_mesh::InkCache,
}

fn make_tex(d: &wgpu::Device, layout: &wgpu::BindGroupLayout, sampler: &wgpu::Sampler, w: u32, h: u32, label: &str, target: bool) -> Tex {
    make_tex_as(d, layout, sampler, w, h, label, target, FORMAT)
}

#[allow(clippy::too_many_arguments)]
fn make_tex_as(
    d: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    sampler: &wgpu::Sampler,
    w: u32,
    h: u32,
    label: &str,
    target: bool,
    format: wgpu::TextureFormat,
) -> Tex {
    let mut usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
    if target {
        usage |= wgpu::TextureUsages::RENDER_ATTACHMENT;
    }
    let texture = d.create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage,
        view_formats: &[],
        texture_binding_view_dimension: None,
    });
    let view = texture.create_view(&Default::default());
    let group = d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some(label),
        layout,
        entries: &[
            wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
            wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(sampler) },
        ],
    });
    Tex { texture, view, group, w, h }
}

fn texture_entry(binding: u32, stage: wgpu::ShaderStages, filterable: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: stage,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

impl Compositor {
    /// A compositor drawing pictures of `width` by `height` (every output it draws into must match).
    pub fn new(gpu: Arc<Gpu>, width: u32, height: u32) -> Self {
        let d = &gpu.device;
        let shader = d.create_shader_module(wgpu::include_wgsl!("shaders.wgsl"));

        let tex_layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("picture"),
            entries: &[
                texture_entry(0, wgpu::ShaderStages::FRAGMENT, true),
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let ink_layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("ink view"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None },
                count: None,
            }],
        });
        let pack_layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("pack"),
            entries: &[
                texture_entry(0, wgpu::ShaderStages::COMPUTE, false),
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });

        let over = wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING;
        let quad_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("quad"),
            bind_group_layouts: &[Some(&tex_layout)],
            immediate_size: 0,
        });
        let quad_pipeline = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("quad"),
            layout: Some(&quad_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("quad_vs"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<QuadInstance>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4, 2 => Float32x4, 3 => Float32x4],
                })],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("quad_fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState { format: FORMAT, blend: Some(over), write_mask: wgpu::ColorWrites::ALL })],
            }),
            multiview_mask: None,
            cache: None,
        });

        let ink_pipeline_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink"),
            bind_group_layouts: &[Some(&ink_layout)],
            immediate_size: 0,
        });
        let ink_pipe = |label: &str, blend: wgpu::BlendState| {
            let face = wgpu::StencilFaceState {
                compare: wgpu::CompareFunction::NotEqual,
                fail_op: wgpu::StencilOperation::Keep,
                depth_fail_op: wgpu::StencilOperation::Keep,
                pass_op: wgpu::StencilOperation::Replace,
            };
            d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&ink_pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("ink_vs"),
                    compilation_options: Default::default(),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<ink_mesh::InkVertex>() as u64,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x4],
                    })],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: STENCIL,
                    depth_write_enabled: Some(false),
                    depth_compare: Some(wgpu::CompareFunction::Always),
                    stencil: wgpu::StencilState { front: face, back: face, read_mask: 0xff, write_mask: 0xff },
                    bias: wgpu::DepthBiasState::default(),
                }),
                multisample: wgpu::MultisampleState { count: INK_SAMPLES, ..Default::default() },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("ink_fs"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState { format: FORMAT, blend: Some(blend), write_mask: wgpu::ColorWrites::ALL })],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
        let ink_pipeline = ink_pipe("ink", over);
        // The eraser clears what is under it: the result is the destination times (1 - 1) = 0.
        let cut = wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::Zero,
            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
            operation: wgpu::BlendOperation::Add,
        };
        let erase_pipeline = ink_pipe("eraser", wgpu::BlendState { color: cut, alpha: cut });

        let pack_pipeline_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("pack"),
            bind_group_layouts: &[Some(&pack_layout)],
            immediate_size: 0,
        });
        let pack_pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("pack uyvy"),
            layout: Some(&pack_pipeline_layout),
            module: &shader,
            entry_point: Some("pack_uyvy"),
            compilation_options: Default::default(),
            cache: None,
        });

        let sampler = |filter| {
            d.create_sampler(&wgpu::SamplerDescriptor {
                label: None,
                mag_filter: filter,
                min_filter: filter,
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                ..Default::default()
            })
        };
        let linear = sampler(wgpu::FilterMode::Linear);
        let nearest = sampler(wgpu::FilterMode::Nearest);

        let ink_view = [2.0 / FRAME_W, -2.0 / FRAME_H, -1.0, 1.0f32];
        let ink_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("ink view"),
            contents: bytemuck::cast_slice(&ink_view),
            usage: wgpu::BufferUsages::UNIFORM,
        });
        let ink_group = d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink view"),
            layout: &ink_layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: ink_buf.as_entire_binding() }],
        });
        let ms = |label, format| {
            d.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: INK_SAMPLES,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
                texture_binding_view_dimension: None,
            })
            .create_view(&Default::default())
        };
        let ink_ms = ms("ink samples", FORMAT);
        let stencil = ms("ink stencil", STENCIL);

        let white = make_tex(d, &tex_layout, &linear, 1, 1, "white", false);
        let ink = make_tex(d, &tex_layout, &linear, width, height, "ink", true);
        let fade = make_tex(d, &tex_layout, &linear, width, height, "fade", true);
        let c = Compositor {
            gpu: gpu.clone(),
            width,
            height,
            quad_pipeline,
            ink_pipeline,
            erase_pipeline,
            pack_pipeline,
            pack_layout,
            tex_layout,
            linear,
            nearest,
            white,
            images: HashMap::new(),
            words: words::Words::new(),
            now: chrono::Local::now(),
            live: HashMap::new(),
            join: None,
            quiz: Default::default(),
            ink,
            ink_ms,
            stencil,
            ink_group,
            fade,
            ink_cache: Default::default(),
        };
        c.upload(&c.white, &[255, 255, 255, 255]);
        c
    }

    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn gpu(&self) -> &Arc<Gpu> {
        &self.gpu
    }

    /// Makes an output this compositor can draw into.
    pub fn output(&self, format: PixelFormat) -> Output {
        Output::new(&self.gpu, &self.pack_layout, self.width, self.height, format)
    }

    fn upload(&self, t: &Tex, premultiplied_rgba: &[u8]) {
        self.gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &t.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            premultiplied_rgba,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4 * t.w), rows_per_image: Some(t.h) },
            wgpu::Extent3d { width: t.w, height: t.h, depth_or_array_layers: 1 },
        );
    }

    fn tex(&self, src: Src<'_>) -> Option<&Tex> {
        match src {
            Src::White => Some(&self.white),
            Src::Image(name) => self.images.get(name),
            Src::Live(id) => self.live.get(id).map(|l| &l.tex),
            Src::Join => self.join.as_ref().map(|(_, t)| t),
            Src::Quiz => self.images.get(QUIZ).filter(|_| self.quiz.phase != Phase::Off),
            Src::Ink => Some(&self.ink),
            Src::Fade => Some(&self.fade),
            Src::Words(l) => self.images.get(&words::Look::of(l, self.now)?.key()),
        }
    }

    /// Loads a picture under the file name layers use. Straight (not premultiplied) RGBA in.
    /// Returns false for a picture the graphics card can't hold.
    pub fn load_image(&mut self, name: &str, image: &image::RgbaImage) -> bool {
        let (w, h) = image.dimensions();
        let max = self.gpu.device.limits().max_texture_dimension_2d;
        if w == 0 || h == 0 || w > max || h > max {
            return false;
        }
        let mut px = image.as_raw().clone();
        for p in px.as_chunks_mut::<4>().0 {
            let a = p[3] as u32;
            for c in &mut p[..3] {
                *c = ((*c as u32 * a + 127) / 255) as u8;
            }
        }
        let t = make_tex(&self.gpu.device, &self.tex_layout, &self.linear, w, h, name, false);
        self.upload(&t, &px);
        self.images.insert(name.to_string(), t);
        true
    }

    /// Makes a picture of every text, clock and timer layer as it reads now. They are kept by
    /// what they show, and dropped once no layer shows it.
    fn prepare_words(&mut self, show: &Show) {
        self.now = chrono::Local::now();
        let mut used = std::collections::HashSet::new();
        for l in show.scenes.iter().flat_map(|s| &s.layers).filter(|l| l.visible) {
            let Some(look) = words::Look::of(l, self.now) else { continue };
            let key = look.key();
            if !self.images.contains_key(&key) {
                let picture = self.words.draw(&look);
                self.load_image(&key, &picture);
            }
            used.insert(key);
        }
        // A colon can't be in a picture file's name, so these never clash with real pictures.
        self.images.retain(|name, _| !name.starts_with("text:") || used.contains(name));
    }

    pub fn forget_image(&mut self, name: &str) {
        self.images.remove(name);
    }

    /// Hands the compositor the newest frame of a live source (`number` goes up by one each
    /// frame, as [`sd_core::frame::LatestFrame`] counts). A frame already uploaded is skipped.
    pub fn set_live_frame(&mut self, source: &str, number: u64, f: &sd_core::VideoFrame) {
        let max = self.gpu.device.limits().max_texture_dimension_2d;
        if f.width > max || f.height > max {
            return;
        }
        let fits = self.live.get(source).is_some_and(|l| l.tex.w == f.width && l.tex.h == f.height && l.layout == f.layout);
        if !fits {
            let format = match f.layout {
                sd_core::PixelLayout::Rgba => wgpu::TextureFormat::Rgba8Unorm,
                sd_core::PixelLayout::Bgra => wgpu::TextureFormat::Bgra8Unorm,
            };
            let tex = make_tex_as(&self.gpu.device, &self.tex_layout, &self.linear, f.width, f.height, "live", false, format);
            self.live.insert(source.to_string(), LiveTex { tex, layout: f.layout, number: 0 });
        }
        let l = self.live.get_mut(source).expect("made above");
        if fits && l.number == number {
            return;
        }
        l.number = number;
        self.gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &l.tex.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &f.data,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(f.stride), rows_per_image: Some(f.height) },
            wgpu::Extent3d { width: f.width, height: f.height, depth_or_array_layers: 1 },
        );
    }

    /// Drops a live source's picture: its layers draw nothing until a new frame comes.
    pub fn forget_live(&mut self, source: &str) {
        self.live.remove(source);
    }

    /// The quiz as it stands; its layers draw it, and nothing while none runs.
    pub fn set_quiz(&mut self, view: &sd_core::quiz::QuizView) {
        if self.quiz == *view {
            return;
        }
        self.quiz = view.clone();
        self.images.remove(QUIZ);
        if view.phase != Phase::Off {
            let picture = quiz::draw(&mut self.words, view);
            self.load_image(QUIZ, &picture);
        }
    }

    /// Sets the address Beam's join code points at. Join layers draw nothing until it is set.
    pub fn set_join_url(&mut self, url: &str) {
        if url.is_empty() {
            self.join = None;
            return;
        }
        if self.join.as_ref().is_some_and(|(u, _)| u == url) {
            return;
        }
        let Ok(code) = qrcode::QrCode::new(url.as_bytes()) else {
            self.join = None;
            return;
        };
        const QUIET: usize = 4;
        let n = code.width();
        let side = n + QUIET * 2;
        let mut px = vec![255u8; side * side * 4];
        for (i, c) in code.to_colors().iter().enumerate() {
            if *c == qrcode::Color::Dark {
                let (x, y) = (i % n + QUIET, i / n + QUIET);
                let o = (y * side + x) * 4;
                px[o..o + 3].copy_from_slice(&[0, 0, 0]);
            }
        }
        // Nearest sampling keeps the modules sharp at any size.
        let t = make_tex(&self.gpu.device, &self.tex_layout, &self.nearest, side as u32, side as u32, "join", false);
        self.upload(&t, &px);
        self.join = Some((url.to_string(), t));
    }

    /// Draws the scene on air (or the fade into it) into `out` and sends it to the GPU.
    /// `clean` leaves the drawing out, for a clean feed.
    pub fn render(&mut self, show: &Show, out: &mut Output, clean: bool) {
        let mut enc = self.gpu.device.create_command_encoder(&Default::default());
        self.encode(show, out, clean, &mut enc);
        self.gpu.queue.submit([enc.finish()]);
        out.submitted();
    }

    /// Like [`render`](Self::render), but records into the caller's encoder, so several outputs
    /// and their readbacks go to the GPU in one submission.
    pub fn encode(&mut self, show: &Show, out: &mut Output, clean: bool, enc: &mut wgpu::CommandEncoder) {
        assert_eq!(out.size(), (self.width, self.height), "outputs must match the compositor size");
        if !clean {
            self.encode_ink(show, enc);
        }
        self.prepare_words(show);
        let fade = show.take.as_ref().and_then(|t| Some((show.scene(&t.from)?, show.scene(&t.to)?, t.progress())));
        // (target, clear first, quads)
        let mut passes: Vec<(&wgpu::TextureView, bool, Vec<QuadDraw>)> = Vec::new();
        let program = show.scene(&show.program).filter(|_| show.blank == Blank::Off);
        match (fade.filter(|_| show.blank == Blank::Off), program) {
            (Some((from, to, p)), _) => {
                passes.push((out.view(), true, self.scene_quads(show, from, clean)));
                passes.push((&self.fade.view, true, self.scene_quads(show, to, clean)));
                // Premultiplied, so tinting every channel by p blends the "to" scene in by p.
                let all = QuadInstance::new(to_clip(Rect::FULL), [0.0, 0.0, 1.0, 1.0], [p, p, p, p]);
                passes.push((out.view(), false, vec![QuadDraw { src: Src::Fade, inst: all }]));
            }
            (None, Some(scene)) => passes.push((out.view(), true, self.scene_quads(show, scene, clean))),
            (None, None) if show.blank == Blank::Test => passes.push((out.view(), true, Self::test_quads())),
            (None, None) => passes.push((out.view(), true, self.logo_quads(show))),
        }

        let all: Vec<QuadInstance> = passes.iter().flat_map(|(_, _, q)| q.iter().map(|d| d.inst)).collect();
        let buf = (!all.is_empty()).then(|| {
            self.gpu.device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("quads"),
                contents: bytemuck::cast_slice(&all),
                usage: wgpu::BufferUsages::VERTEX,
            })
        });
        let mut first = 0u32;
        for (view, clear, quads) in &passes {
            let load = if *clear { wgpu::LoadOp::Clear(wgpu::Color::BLACK) } else { wgpu::LoadOp::Load };
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("scene"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load, store: wgpu::StoreOp::Store },
                })],
                ..Default::default()
            });
            if let Some(buf) = &buf {
                pass.set_pipeline(&self.quad_pipeline);
                pass.set_vertex_buffer(0, buf.slice(..));
                for (k, q) in quads.iter().enumerate() {
                    let Some(t) = self.tex(q.src) else { continue };
                    pass.set_bind_group(0, &t.group, &[]);
                    let at = first + k as u32;
                    pass.draw(0..6, at..at + 1);
                }
            }
            first += quads.len() as u32;
        }
        out.encode_readback(&self.pack_pipeline, enc);
    }

    /// What is drawn instead of a scene: the logo, whole and centered, or nothing but black.
    /// 75% color bars inside a white border, which shows a screen that crops the picture.
    fn test_quads<'a>() -> Vec<QuadDraw<'a>> {
        const BARS: [[f32; 3]; 7] = [[1., 1., 1.], [1., 1., 0.], [0., 1., 1.], [0., 1., 0.], [1., 0., 1.], [1., 0., 0.], [0., 0., 1.]];
        const EDGE: f32 = 8.0;
        let quad = |r: Rect, [red, green, blue]: [f32; 3]| QuadDraw {
            src: Src::White,
            inst: QuadInstance::new(to_clip(r), [0.0, 0.0, 1.0, 1.0], [red, green, blue, 1.0]),
        };
        let w = (FRAME_W - 2.0 * EDGE) / BARS.len() as f32;
        let bars = BARS
            .iter()
            .enumerate()
            .map(|(i, c)| quad(Rect { x: EDGE + i as f32 * w, y: EDGE, w, h: FRAME_H - 2.0 * EDGE }, c.map(|v| v * 0.75)));
        std::iter::once(quad(Rect::FULL, [1.0; 3])).chain(bars).collect()
    }

    fn logo_quads<'a>(&self, show: &'a Show) -> Vec<QuadDraw<'a>> {
        let Some(t) = self.tex(Src::Image(&show.logo)).filter(|_| show.blank == Blank::Logo) else { return Vec::new() };
        let p = fit::fit(t.w as f32, t.h as f32, Rect::FULL, Fit::Contain, Crop::Center);
        vec![QuadDraw { src: Src::Image(&show.logo), inst: QuadInstance::new(to_clip(p.dest), p.uv, [1.0; 4]) }]
    }

    fn scene_quads<'a>(&self, show: &Show, scene: &'a Scene, clean: bool) -> Vec<QuadDraw<'a>> {
        let mut out = Vec::new();
        for l in scene.layers.iter().filter(|l| l.visible && l.opacity > 0.0) {
            let o = l.opacity;
            let tint = [o, o, o, o];
            let picture = |src: Src<'a>, fit_: Fit, crop: Crop| -> Option<QuadDraw<'a>> {
                let t = self.tex(src)?;
                let p = fit::fit(t.w as f32, t.h as f32, l.rect, fit_, crop);
                {
                    let mut inst = QuadInstance::new(to_clip(p.dest), p.uv, tint);
                    if matches!(src, Src::Live(_)) {
                        inst.opts[0] = 1.0;
                    }
                    (p.dest.w > 0.0 && p.dest.h > 0.0).then_some(QuadDraw { src, inst })
                }
            };
            let q = match &l.kind {
                LayerKind::Background(Background::Blank { color }) => Some(QuadDraw {
                    src: Src::White,
                    inst: QuadInstance::new(to_clip(l.rect), [0.0, 0.0, 1.0, 1.0], color.with_alpha(o).premultiplied()),
                }),
                LayerKind::Background(Background::Image { file, fit: f, crop }) => picture(Src::Image(file), *f, *crop),
                LayerKind::Image { file, fit: f } => picture(Src::Image(file), *f, Crop::Center),
                LayerKind::Background(Background::Live { source, fit: f, crop }) | LayerKind::Live { source, fit: f, crop } => {
                    picture(Src::Live(source), *f, *crop)
                }
                LayerKind::BeamJoin { .. } => picture(Src::Join, Fit::Contain, Crop::Center),
                LayerKind::Quiz => picture(Src::Quiz, Fit::Fill, Crop::Center),
                LayerKind::Text { .. } | LayerKind::Clock { .. } | LayerKind::Timer { .. } => {
                    Some(QuadDraw { src: Src::Words(l), inst: QuadInstance::new(to_clip(l.rect), [0.0, 0.0, 1.0, 1.0], tint) })
                }
                LayerKind::Ink if clean || show.ink.hidden => None,
                // The ink surface covers the whole frame; the layer's box is the drawing area,
                // so only that part of the surface shows.
                LayerKind::Ink => {
                    let r = l.rect;
                    let uv = [r.x / FRAME_W, r.y / FRAME_H, (r.x + r.w) / FRAME_W, (r.y + r.h) / FRAME_H];
                    Some(QuadDraw { src: Src::Ink, inst: QuadInstance::new(to_clip(r), uv, tint) })
                }
            };
            out.extend(q);
            // The lobby's join code lies over the quiz picture, within the layer's box.
            if matches!(l.kind, LayerKind::Quiz) && self.quiz.phase == Phase::Lobby {
                let (sx, sy) = (l.rect.w / FRAME_W, l.rect.h / FRAME_H);
                let r = quiz::CODE;
                let rect = Rect { x: l.rect.x + r.x * sx, y: l.rect.y + r.y * sy, w: r.w * sx, h: r.h * sy };
                if let Some(t) = self.tex(Src::Join) {
                    let p = fit::fit(t.w as f32, t.h as f32, rect, Fit::Contain, Crop::Center);
                    out.push(QuadDraw { src: Src::Join, inst: QuadInstance::new(to_clip(p.dest), p.uv, tint) });
                }
            }
        }
        out
    }

    /// Draws every stroke into the ink surface.
    fn encode_ink(&mut self, show: &Show, enc: &mut wgpu::CommandEncoder) {
        let (done, live) = self.ink_cache.update(&show.ink.strokes, show.ink.remote.iter().chain(&show.ink.live));

        let mut verts: Vec<ink_mesh::InkVertex> = Vec::new();
        let mut idx: Vec<u32> = Vec::new();
        let mut draws: Vec<InkDraw> = Vec::new();
        for m in done.iter().chain(&live) {
            for p in m.pieces.iter().filter(|p| !p.indices.is_empty()) {
                let base = verts.len() as i32;
                let start = idx.len() as u32;
                verts.extend_from_slice(&p.vertices);
                idx.extend_from_slice(&p.indices);
                draws.push((start..idx.len() as u32, base, m.erase));
            }
        }
        let d = &self.gpu.device;
        let buffers = (!draws.is_empty()).then(|| {
            let v = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("ink vertices"),
                contents: bytemuck::cast_slice(&verts),
                usage: wgpu::BufferUsages::VERTEX,
            });
            let i = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("ink indices"),
                contents: bytemuck::cast_slice(&idx),
                usage: wgpu::BufferUsages::INDEX,
            });
            (v, i)
        });
        // Each piece gets its own stencil value 1 to 255; past 255 a new pass clears the stencil.
        let chunks: Vec<&[InkDraw]> = if draws.is_empty() { vec![&[]] } else { draws.chunks(255).collect() };
        for (n, chunk) in chunks.into_iter().enumerate() {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.ink_ms,
                    depth_slice: None,
                    resolve_target: Some(&self.ink.view),
                    ops: wgpu::Operations {
                        load: if n == 0 { wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT) } else { wgpu::LoadOp::Load },
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.stencil,
                    depth_ops: None,
                    stencil_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(0), store: wgpu::StoreOp::Discard }),
                }),
                ..Default::default()
            });
            let Some((v, i)) = &buffers else { continue };
            pass.set_bind_group(0, &self.ink_group, &[]);
            pass.set_vertex_buffer(0, v.slice(..));
            pass.set_index_buffer(i.slice(..), wgpu::IndexFormat::Uint32);
            for (k, (range, base, erase)) in chunk.iter().enumerate() {
                pass.set_pipeline(if *erase { &self.erase_pipeline } else { &self.ink_pipeline });
                pass.set_stencil_reference(k as u32 + 1);
                pass.draw_indexed(range.clone(), *base, 0..1);
            }
        }
    }
}

/// A poll that never blocks, for a frame loop.
pub fn wgpu_poll() -> wgpu::PollType {
    wgpu::PollType::Poll
}

/// A poll that waits for everything in flight.
pub fn wgpu_wait() -> wgpu::PollType {
    wgpu::PollType::wait_indefinitely()
}
