// The NDI picture. Runs in a hidden window showing the same output page as a display output,
// draws what that page shows onto one canvas, and sends it. Only ever loads local files.
const { contextBridge, ipcRenderer } = require('electron');
const { pathToFileURL } = require('url');
const { fitRect } = require('./fit');

contextBridge.exposeInMainWorld('outputView', {
  onMessage: cb => ipcRenderer.on('output:msg', (_e, m) => cb(m)),
  ready: () => ipcRenderer.send('output:ready'),
});

const arg = name => (process.argv.find(a => a.startsWith(`--sd-${name}=`)) || '').split('=').slice(1).join('=');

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
uniform float packed, width;
in vec2 uv;
out vec4 color;
void main() {
  if (packed < 0.5) { color = texture(picture, uv); return; }
  // UYVY (BT.709), one texel for two pixels: half the bytes to read back and send.
  vec2 half_ = vec2(0.5 / width, 0);
  vec3 a = texture(picture, uv - half_).rgb, b = texture(picture, uv + half_).rgb, m = (a + b) * 0.5;
  const vec3 Y = vec3(0.1826, 0.6142, 0.0620);
  color = vec4(0.5 + dot(m, vec3(-0.1006, -0.3386, 0.4392)), 0.0627 + dot(a, Y),
               0.5 + dot(m, vec3(0.4392, -0.3989, -0.0403)), 0.0627 + dot(b, Y));
}`;

async function run() {
  const grandi = (await import(pathToFileURL(require.resolve('grandi')).href)).default;
  if (!grandi.isSupportedCPU()) throw new Error('NDI is not supported on this computer');
  grandi.initialize();
  const width = Number(arg('width')), height = Number(arg('height'));
  const sender = await grandi.send({ name: arg('name'), clockVideo: false });

  const flat = document.createElement('canvas'); flat.width = width; flat.height = height;
  const ctx = flat.getContext('2d');
  const out = document.createElement('canvas'); out.width = width; out.height = height;
  const gl = out.getContext('webgl2', { alpha: true, premultipliedAlpha: false, powerPreference: 'high-performance' });
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
  }
  gl.linkProgram(program); gl.useProgram(program);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  gl.uniform1f(gl.getUniformLocation(program, 'width'), width);
  gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
  const rb = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, width, height);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);

  const slots = [0, 1, 2].map(() => {
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, width * height * 4, gl.STREAM_READ);
    return { pbo, data: new Uint8Array(width * height * 4), sync: null, busy: false, strip: false };
  });
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  const queue = [];
  let sending = false, dropped = 0;

  // Returns true when part of the frame is see-through (a 1/2 or 1/3 drawing area).
  function compose() {
    const stage = document.getElementById('stage'), video = document.getElementById('video'), ink = document.getElementById('ink');
    const x = stage.offsetLeft, y = stage.offsetTop, w = stage.offsetWidth, h = stage.offsetHeight;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.fillStyle = getComputedStyle(stage).backgroundColor;
    ctx.fillRect(x, y, w, h);
    if (video.style.display !== 'none' && video.srcObject && video.readyState >= 2) {
      const css = video.style.objectFit || 'contain';
      const side = (video.style.objectPosition || '').split(' ');
      const crop = ['left', 'right'].find(s => side[0] === s) || ['top', 'bottom'].find(s => side[1] === s) || 'center';
      const r = fitRect(video.videoWidth, video.videoHeight, w, h, css === 'cover' && crop !== 'center' ? 'crop' : css, crop);
      ctx.drawImage(video, x + r.x, y + r.y, r.w, r.h);
    }
    ctx.globalAlpha = Number(getComputedStyle(ink).opacity); // follows the page's fade when hiding
    if (ctx.globalAlpha) for (const c of ink.children) ctx.drawImage(c, x, y, w, h);
    ctx.restore();
    return w < width - 1;
  }

  function poll() {
    const slot = queue[0];
    if (!slot || sending || gl.clientWaitSync(slot.sync, 0, 0) === gl.TIMEOUT_EXPIRED) return;
    queue.shift();
    gl.deleteSync(slot.sync); slot.sync = null;
    const bytes = width * height * (slot.strip ? 4 : 2);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, slot.data, 0, bytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    sending = slot.busy = true;
    sender.video({
      xres: width, yres: height, frameRateN: 30, frameRateD: 1, pictureAspectRatio: width / height,
      fourCC: slot.strip ? grandi.FourCC.RGBA : grandi.FourCC.UYVY, frameFormatType: grandi.FrameType.Progressive,
      lineStrideBytes: width * (slot.strip ? 4 : 2), data: Buffer.from(slot.data.buffer, 0, bytes),
    }).catch(() => dropped++).finally(() => { sending = slot.busy = false; });
  }

  function frame() {
    const slot = slots.find(s => !s.sync && !s.busy);
    if (!slot) { dropped++; return; }
    slot.strip = compose();
    const w = slot.strip ? width : width / 2;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, flat);
    gl.viewport(0, 0, w, height);
    gl.uniform1f(gl.getUniformLocation(program, 'packed'), slot.strip ? 0 : 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.readPixels(0, 0, w, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    queue.push(slot);
  }

  setInterval(poll, 4);
  setInterval(frame, 1000 / 30);
  setInterval(() => ipcRenderer.send('mixer:status', { name: sender.sourceName(), clients: sender.connections(), dropped }), 1000);
}

addEventListener('DOMContentLoaded', () => run().catch(e => ipcRenderer.send('mixer:status', { error: String(e.message || e) })));
