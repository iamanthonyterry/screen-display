// Screen Display compositor shaders. Colors are premultiplied everywhere.

// ---- textured quads: backgrounds, pictures, the ink surface, the join code, a scene in a fade ----

struct Quad {
    // destination in clip space: x, y (top left), w, h
    @location(0) dest: vec4<f32>,
    // texture coordinates: u0, v0, u1, v1
    @location(1) uv: vec4<f32>,
    // multiplies the texture (premultiplied), so it carries both a tint and the opacity
    @location(2) tint: vec4<f32>,
    // x: 1 when the texture is straight alpha (live video) and must be premultiplied here
    @location(3) opts: vec4<f32>,
}

struct QuadOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) tint: vec4<f32>,
    @location(2) straight: f32,
}

@group(0) @binding(0) var quad_tex: texture_2d<f32>;
@group(0) @binding(1) var quad_samp: sampler;

@vertex
fn quad_vs(@builtin(vertex_index) vi: u32, q: Quad) -> QuadOut {
    // two triangles from four corners: 0 1 2, 2 1 3
    var corners = array<vec2<f32>, 6>(
        vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0),
        vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
    );
    let c = corners[vi];
    var out: QuadOut;
    out.pos = vec4(q.dest.x + c.x * q.dest.z, q.dest.y - c.y * q.dest.w, 0.0, 1.0);
    out.uv = vec2(mix(q.uv.x, q.uv.z, c.x), mix(q.uv.y, q.uv.w, c.y));
    out.tint = q.tint;
    out.straight = q.opts.x;
    return out;
}

@fragment
fn quad_fs(in: QuadOut) -> @location(0) vec4<f32> {
    var c = textureSample(quad_tex, quad_samp, in.uv);
    if (in.straight > 0.5) {
        c = vec4(c.rgb * c.a, c.a);
    }
    return c * in.tint;
}

// ---- ink: tessellated strokes, each drawn once per pixel with the stencil ----

struct InkView {
    // frame pixels to clip space: scale x, scale y, offset x, offset y
    xform: vec4<f32>,
}

@group(0) @binding(0) var<uniform> ink_view: InkView;

struct InkOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) color: vec4<f32>,
}

@vertex
fn ink_vs(@location(0) p: vec2<f32>, @location(1) color: vec4<f32>) -> InkOut {
    var out: InkOut;
    out.pos = vec4(p * ink_view.xform.xy + ink_view.xform.zw, 0.0, 1.0);
    out.color = color;
    return out;
}

@fragment
fn ink_fs(in: InkOut) -> @location(0) vec4<f32> {
    return in.color;
}

// ---- output packing: RGBA to UYVY 4:2:2, BT.709 limited range, for NDI ----

@group(0) @binding(0) var pack_src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> pack_dst: array<u32>;

fn luma(c: vec3<f32>) -> f32 {
    return 16.0 + 219.0 * dot(c, vec3(0.2126, 0.7152, 0.0722));
}

@compute @workgroup_size(16, 16)
fn pack_uyvy(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(pack_src);
    let half_w = size.x / 2u;
    if (id.x >= half_w || id.y >= size.y) {
        return;
    }
    // premultiplied over black is what a receiver without alpha shows
    let a = textureLoad(pack_src, vec2(id.x * 2u, id.y), 0).rgb;
    let b = textureLoad(pack_src, vec2(id.x * 2u + 1u, id.y), 0).rgb;
    let avg = (a + b) * 0.5;
    let y0 = luma(a);
    let y1 = luma(b);
    let ly = dot(avg, vec3(0.2126, 0.7152, 0.0722));
    let u = 128.0 + 224.0 * (avg.b - ly) / 1.8556;
    let v = 128.0 + 224.0 * (avg.r - ly) / 1.5748;
    let q = vec4<u32>(vec4(clamp(u, 16.0, 240.0), clamp(y0, 16.0, 235.0), clamp(v, 16.0, 240.0), clamp(y1, 16.0, 235.0)) + 0.5);
    // memory order U Y0 V Y1
    pack_dst[id.y * half_w + id.x] = q.x | (q.y << 8u) | (q.z << 16u) | (q.w << 24u);
}
