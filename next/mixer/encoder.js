// Reads a canvas back from the GPU without waiting on it, packed the way an output wants it.
// mode: 'uyvy' (opaque NDI, half the bytes), 'rgba' (NDI with see-through parts), 'bgra' (Syphon).
const VERT = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  uv = p; // unflipped, so rows read back top first
  gl_Position = vec4(p * 2.0 - 1.0, 0, 1);
}`;
const FRAG = `#version 300 es
precision highp float;
uniform sampler2D picture;
uniform int mode;
uniform float width;
in vec2 uv;
out vec4 color;
void main() {
  if (mode == 1) { color = texture(picture, uv); return; }
  if (mode == 2) { color = texture(picture, uv).bgra; return; }
  // UYVY (BT.709), one texel for two pixels.
  vec2 half_ = vec2(0.5 / width, 0);
  vec3 a = texture(picture, uv - half_).rgb, b = texture(picture, uv + half_).rgb, m = (a + b) * 0.5;
  const vec3 Y = vec3(0.1826, 0.6142, 0.0620);
  color = vec4(0.5 + dot(m, vec3(-0.1006, -0.3386, 0.4392)), 0.0627 + dot(a, Y),
               0.5 + dot(m, vec3(0.4392, -0.3989, -0.0403)), 0.0627 + dot(b, Y));
}`;
const MODES = { uyvy: 0, rgba: 1, bgra: 2 };

// send(bytes, mode, width, height) may return a promise; the next frame waits for it.
function createEncoder(send) {
  const out = document.createElement('canvas');
  const gl = out.getContext('webgl2', { premultipliedAlpha: false, powerPreference: 'high-performance' });
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
  }
  gl.linkProgram(program); gl.useProgram(program);
  const modeAt = gl.getUniformLocation(program, 'mode'), widthAt = gl.getUniformLocation(program, 'width');
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
  const rb = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);

  let size = '', slots = [], queue = [], sending = false, dropped = 0, closed = false;
  function resize(w, h) {
    size = `${w}x${h}`;
    for (const s of slots) { gl.deleteBuffer(s.pbo); if (s.sync) gl.deleteSync(s.sync); }
    queue = [];
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
    slots = [0, 1, 2].map(() => {
      const pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, w * h * 4, gl.STREAM_READ);
      return { pbo, data: new Uint8Array(w * h * 4), sync: null, busy: false };
    });
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  const timer = setInterval(() => {
    const slot = queue[0];
    if (!slot || sending || gl.clientWaitSync(slot.sync, 0, 0) === gl.TIMEOUT_EXPIRED) return;
    queue.shift();
    gl.deleteSync(slot.sync); slot.sync = null;
    const bytes = slot.w * slot.h * (slot.mode === 'uyvy' ? 2 : 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, slot.data, 0, bytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    sending = slot.busy = true;
    Promise.resolve().then(() => !closed && send(slot.data.subarray(0, bytes), slot.mode, slot.w, slot.h))
      .catch(() => dropped++).finally(() => { sending = slot.busy = false; });
  }, 4);

  return {
    get dropped() { return dropped; },
    frame(source, mode) {
      const w = source.width, h = source.height;
      if (size !== `${w}x${h}`) resize(w, h);
      const slot = slots.find(s => !s.sync && !s.busy);
      if (!slot) { dropped++; return; }
      const across = mode === 'uyvy' ? w / 2 : w;
      Object.assign(slot, { w, h, mode });
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.viewport(0, 0, across, h);
      gl.uniform1i(modeAt, MODES[mode]);
      gl.uniform1f(widthAt, w);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
      gl.readPixels(0, 0, across, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      queue.push(slot);
    },
    close() { closed = true; clearInterval(timer); gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}

module.exports = { createEncoder };
