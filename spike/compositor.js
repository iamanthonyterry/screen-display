// WebGL2 mixer: camera and NDI crossfaded, ink on top of Program, clean feed without it.
const VERT = `#version 300 es
uniform float flip;
out vec2 uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  uv = vec2(p.x, mix(1.0 - p.y, p.y, flip));
  gl_Position = vec4(p * 2.0 - 1.0, 0, 1);
}`;
const FRAG = `#version 300 es
precision highp float;
uniform sampler2D cam, ndi, ink;
uniform float fade, inkOn, uyvy, bgr, stampH, packed, outWidth;
uniform vec2 ndiSize;
in vec2 uv;
out vec4 color;
vec3 ndiColor(vec2 uv) {
  if (uyvy < 0.5) { vec3 c = texture(ndi, uv).rgb; return bgr > 0.5 ? c.bgr : c; }
  ivec2 p = ivec2(uv * ndiSize);
  vec4 t = texelFetch(ndi, ivec2(p.x / 2, p.y), 0); // U Y0 V Y1
  float y = 1.164 * (((p.x & 1) == 0 ? t.g : t.a) - 0.0627);
  float u = t.r - 0.5, v = t.b - 0.5;
  return vec3(y + 1.793 * v, y - 0.213 * u - 0.533 * v, y + 2.112 * u);
}
vec3 compose(vec2 uv) {
  vec3 n = ndiColor(uv);
  vec3 c = mix(texture(cam, uv).rgb, n, fade);
  if (uv.y < stampH) c = n; // measuring: keep the frame stamp readable during fades
  vec4 i = texture(ink, uv);
  return c * (1.0 - i.a * inkOn) + i.rgb * inkOn;
}
// Outputs are packed as UYVY (BT.709), one texel for two pixels: half the bytes to read back and send.
void main() {
  if (packed < 0.5) { color = vec4(compose(uv), 1); return; }
  vec2 half_ = vec2(0.5 / outWidth, 0);
  vec3 a = compose(uv - half_), b = compose(uv + half_), m = (a + b) * 0.5;
  const vec3 Y = vec3(0.1826, 0.6142, 0.0620);
  color = vec4(0.5 + dot(m, vec3(-0.1006, -0.3386, 0.4392)), 0.0627 + dot(a, Y),
               0.5 + dot(m, vec3(0.4392, -0.3989, -0.0403)), 0.0627 + dot(b, Y));
}`;

// Milliseconds per stage, summarised at the end of a measuring run.
const times = {};
export const took = (stage, since) => (times[stage] ||= []).push(performance.now() - since);
export const timings = () => Object.fromEntries(Object.entries(times).map(([stage, all]) => {
  const s = [...all].sort((a, b) => a - b), at = q => +s[Math.floor(q * (s.length - 1))].toFixed(1);
  return [stage, { n: s.length, p50: at(0.5), p99: at(0.99) }];
}));

export function createCompositor(width, height, stampH) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const gl = canvas.getContext('webgl2', { alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
  }
  gl.linkProgram(program); gl.useProgram(program);
  const loc = n => gl.getUniformLocation(program, n);
  const textures = ['cam', 'ndi', 'ink'].map((name, i) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.uniform1i(loc(name), i);
    return t;
  });
  gl.uniform1f(loc('stampH'), stampH);
  gl.uniform1f(loc('outWidth'), width);

  const upload = (i, ...args) => {
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, textures[i]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ...args);
  };

  function draw(fbo, flip, fade, inkOn) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, fbo ? width / 2 : width, height); // an fbo is an output, which is packed
    gl.uniform1f(loc('packed'), fbo ? 1 : 0);
    gl.uniform1f(loc('flip'), flip);
    gl.uniform1f(loc('fade'), fade);
    gl.uniform1f(loc('inkOn'), inkOn);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // One asynchronous readback ring per output, so the GPU is never waited on.
  function readback(send, stats) {
    const fbo = gl.createFramebuffer(), rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, width / 2, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
    const slots = [0, 1, 2].map(() => {
      const pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, width * height * 2, gl.STREAM_READ);
      return { pbo, sync: null, data: new Uint8Array(width * height * 2) };
    });
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const queue = [];
    let sending = false;
    return {
      fbo,
      read() {
        const slot = slots.find(s => !s.sync && !s.busy);
        if (!slot) { stats.outputDropped++; return; }
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
        gl.readPixels(0, 0, width / 2, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        slot.at = performance.now();
        queue.push(slot);
      },
      poll() {
        const slot = queue[0];
        if (!slot || sending || gl.clientWaitSync(slot.sync, 0, 0) === gl.TIMEOUT_EXPIRED) return;
        queue.shift();
        gl.deleteSync(slot.sync); slot.sync = null;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
        took('fence', slot.at);
        let t = performance.now();
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, slot.data);
        took('copyBack', t);
        t = performance.now();
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        sending = slot.busy = true;
        send(slot.data).catch(() => stats.sendErrors++).finally(() => { took('send', t); sending = slot.busy = false; });
      },
    };
  }

  return {
    canvas, draw, readback,
    error: () => gl.getError(),
    camera: video => upload(0, gl.RGBA, gl.UNSIGNED_BYTE, video),
    ink: source => { gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); upload(2, gl.RGBA, gl.UNSIGNED_BYTE, source); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); },
    ndi(f, isUyvy) {
      const w = isUyvy ? f.xres / 2 : f.xres;
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, f.lineStrideBytes / 4);
      upload(1, w, f.yres, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(f.data.buffer, f.data.byteOffset, f.data.byteLength));
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.uniform1f(loc('uyvy'), isUyvy ? 1 : 0);
      gl.uniform1f(loc('bgr'), isUyvy ? 0 : 1);
      gl.uniform2f(loc('ndiSize'), f.xres, f.yres);
    },
  };
}
