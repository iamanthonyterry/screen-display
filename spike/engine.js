// The show: sources in, one picture out, 30 times a second. React only reads stats from it.
import { createCompositor, took, timings } from './compositor';

const FPS = 30;

async function openCamera(fake) {
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('no answer in 15 s')), 15000));
  const open = async () => {
    const first = await navigator.mediaDevices.getUserMedia({ video: true });
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    const wanted = fake ? devices[0] : devices.find(d => /FaceTime/i.test(d.label)) || devices[0];
    first.getTracks().forEach(t => t.stop());
    return navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: wanted.deviceId }, width: 1920, height: 1080, frameRate: 30 } });
  };
  const start = async () => {
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = await open();
    await video.play(); // resolves only once pictures arrive
    return video;
  };
  return Promise.race([start(), timeout]);
}

export async function createEngine(config) {
  const height = config.size, width = height * 16 / 9;
  const stats = { camera: 'starting', ndi: 'none', frames: 0, lateTicks: 0, outputDropped: 0, sendErrors: 0, ndiIn: 0, ndiInDropped: 0, maxTickMs: 0, glError: 0 };
  const stampH = config.measure ? Math.floor(width / 64) / height : 0;
  const mixer = createCompositor(width, height, stampH);
  const ink = document.createElement('canvas');
  ink.width = width; ink.height = height;
  const pen = ink.getContext('2d');
  Object.assign(pen, { strokeStyle: '#ff3b30', lineWidth: height / 180, lineCap: 'round', lineJoin: 'round' });
  let inkDirty = true, fade = 0, target = 0, fadeMs = 1000, pending = null, live = 0, display = null, last = null;

  const point = e => {
    const r = mixer.canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width * width, (e.clientY - r.top) / r.height * height];
  };
  const line = (a, b) => { pen.beginPath(); pen.moveTo(...a); pen.lineTo(...b); pen.stroke(); inkDirty = true; };
  mixer.canvas.addEventListener('pointerdown', e => { mixer.canvas.setPointerCapture(e.pointerId); last = point(e); line(last, last); });
  mixer.canvas.addEventListener('pointermove', e => { if (last) { const p = point(e); line(last, p); last = p; } });
  for (const t of ['pointerup', 'pointercancel']) mixer.canvas.addEventListener(t, () => { last = null; });

  let video = null;
  openCamera(config.fakeCamera).then(v => { video = v; stats.camera = v.srcObject.getVideoTracks()[0].label; })
    .catch(e => { stats.camera = 'unavailable: ' + e.message; });

  const outputs = [];
  for (const [name, inkOn] of [['SD Spike Program', 1], ['SD Spike Clean', 0]].slice(0, config.outputs)) {
    const send = await window.spike.sender(name, width, height);
    outputs.push({ ...mixer.readback(send, stats), inkOn });
  }

  function useSource(source) {
    const mine = ++live;
    stats.ndi = source.name;
    window.spike.receive(source, (f, uyvy) => { stats.ndiIn++; pending = [f, uyvy]; }, () => mine === live)
      .then(n => { stats.ndiInDropped += n; })
      .catch(e => { stats.ndi = 'error: ' + e.message; });
  }

  function render() {
    fade = target > fade ? Math.min(target, fade + 1000 / FPS / fadeMs) : Math.max(target, fade - 1000 / FPS / fadeMs);
    let t = performance.now();
    if (video) { mixer.camera(video); took('uploadCamera', t); t = performance.now(); }
    if (pending) { mixer.ndi(...pending); pending = null; took('uploadNdi', t); t = performance.now(); }
    if (inkDirty) { mixer.ink(ink); inkDirty = false; took('uploadInk', t); }
    for (const o of outputs) { mixer.draw(o.fbo, 1, fade, o.inkOn); o.read(); }
    mixer.draw(null, 0, fade, 1);
    if (display && !display.closed) { t = performance.now(); display.document.querySelector('canvas').getContext('2d').drawImage(mixer.canvas, 0, 0); took('display', t); }
    if (++stats.frames % 150 === 0) stats.glError ||= mixer.error(); // a stall, so only now and then
  }

  let next = performance.now();
  (function tick() {
    const now = performance.now();
    outputs.forEach(o => o.poll());
    if (now >= next) {
      const missed = Math.floor((now - next) / (1000 / FPS));
      stats.lateTicks += missed;
      next += (missed + 1) * 1000 / FPS;
      render();
      stats.maxTickMs = Math.max(stats.maxTickMs, performance.now() - now);
    }
    setTimeout(tick, 2);
  })();

  return {
    canvas: mixer.canvas, stats, useSource, timings,
    fadeTo: (v, ms) => { target = v; fadeMs = ms; },
    get target() { return target; },
    clearInk: () => { pen.clearRect(0, 0, width, height); inkDirty = true; },
    scribble(t) { // measuring: keep ink changing, below the frame stamp
      const at = k => [width * (0.5 + 0.4 * Math.sin(k)), height * (0.6 + 0.3 * Math.sin(k * 1.7))];
      line(at(t), at(t + 0.05));
    },
    openDisplay() {
      display = window.open('about:blank', 'sd-spike-display');
      display.document.body.style.cssText = 'margin:0;background:#000;cursor:none';
      display.document.body.innerHTML = `<canvas width="${width}" height="${height}" style="width:100vw;height:100vh;object-fit:contain"></canvas>`;
    },
  };
}
