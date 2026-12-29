// Opens each source once, however many scenes use it. picture() returns something drawImage takes.
const fs = require('fs');
const { fitRect } = require('../fit');

const two = n => String(n).padStart(2, '0');
const span = s => `${s >= 3600 ? Math.floor(s / 3600) + ':' + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)}:${two(s % 60)}`;
function timerText(s, end) {
  if (s.mode === 'clock') return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (s.mode === 'until') { const t = new Date(), [h, m] = s.at.split(':'); t.setHours(+h, +m, 0, 0); return span(Math.max(0, Math.ceil((t - Date.now()) / 1000))); }
  return span(end ? Math.max(0, Math.ceil((end - Date.now()) / 1000)) : s.seconds);
}
const wrap = (ctx, text, width) => text.split('\n').flatMap(line => line.split(' ').reduce((out, word) => {
  const last = out.length - 1, joined = out[last] ? `${out[last]} ${word}` : word;
  if (last >= 0 && ctx.measureText(joined).width <= width) out[last] = joined; else out.push(word);
  return out;
}, ['']));
const HEIGHT = { small: 0.07, medium: 0.11, large: 0.18 };
// Text and timers are painted at the size of the box, so they stay sharp. No background lets what is under show.
function paintText(ctx, box, s, end) {
  const text = s.type === 'timer' ? timerText(s, end) : s.text;
  // a lower third is a short wide box: the letters fill more of it
  let size = box.h * (s.type === 'timer' ? 0.3 : HEIGHT[s.size]) * (box.w / box.h > 3 ? 2.4 : 1), lines;
  ctx.save();
  ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();
  // words wrap to the box, then the letters shrink until everything fits
  for (;; size *= 0.92) {
    ctx.font = `700 ${Math.round(size)}px system-ui, sans-serif`;
    lines = wrap(ctx, text, box.w * 0.94);
    if (size <= 8 || (lines.length * size * 1.25 <= box.h * 0.92 && lines.every(l => ctx.measureText(l).width <= box.w * 0.94))) break;
  }
  if (s.bg) { ctx.fillStyle = s.bg; ctx.fillRect(box.x, box.y, box.w, box.h); }
  ctx.fillStyle = s.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = size / 8;
  lines.forEach((l, i) => ctx.fillText(l, box.x + box.w / 2, box.y + box.h / 2 + (i - (lines.length - 1) / 2) * size * 1.25, box.w * 0.94));
  ctx.restore();
}

function createSources({ grandi, mediaFile, ownNames, countdowns }) {
  const open = new Map(); // source id -> { key, picture, close, state }
  let finder = null, found = [];

  async function findNdi() {
    finder ||= await grandi.find({ showLocalSources: true });
    await finder.wait(500);
    // never this app's own outputs: that would feed the picture back into itself
    found = finder.sources().filter(s => !ownNames().includes(s.name)); // full name: another computer may use ours
    return found.map(s => s.name);
  }

  function video(entry, constraints) {
    const el = document.createElement('video');
    el.muted = true;
    let stream = null, closed = false, retry = null;
    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints });
        if (closed) return stream.getTracks().forEach(t => t.stop());
        el.srcObject = stream;
        await el.play();
        entry.state = 'live';
        stream.getVideoTracks()[0].onended = () => { entry.state = 'lost'; retry = setTimeout(start, 2000); };
      } catch (e) {
        entry.state = e.name;
        if (!closed) retry = setTimeout(start, 3000);
      }
    };
    start();
    entry.picture = () => el.readyState >= 2 && entry.state === 'live' ? { image: el, w: el.videoWidth, h: el.videoHeight } : null;
    entry.close = () => { closed = true; clearTimeout(retry); stream?.getTracks().forEach(t => t.stop()); };
  }

  // NDI's frame sync evens out arrival times: each tick takes the newest picture.
  function ndi(entry, name) {
    let closed = false, receiver = null, sync = null, frame = null, stamp = null, pulling = false, lastSeen = 0, timer = null;
    const connect = async () => {
      const source = found.find(s => s.name === name);
      if (!source) { timer = setTimeout(connect, 1000); return; }
      try {
        receiver = await grandi.receive({ source, colorFormat: grandi.ColorFormat.BGRX_BGRA });
        sync = await grandi.frameSync(receiver);
        if (closed) release();
      } catch (e) { console.error('NDI connect', e.message); entry.state = String(e.message || e); timer = setTimeout(connect, 2000); }
    };
    const release = () => { sync?.destroy(); receiver?.destroy(); sync = receiver = null; };
    const pull = async () => {
      if (!sync || pulling) return;
      pulling = true;
      try {
        const f = await sync.video();
        // frame sync repeats the last picture, so only a new time counts as a new frame
        const at = f.timestamp ?? f.timecode;
        if (f.type === 'video' && at !== stamp) {
          stamp = at;
          const next = new VideoFrame(new Uint8Array(f.data.buffer, f.data.byteOffset, f.data.byteLength), {
            format: f.fourCC === grandi.FourCC.BGRA ? 'BGRA' : 'BGRX', codedWidth: f.xres, codedHeight: f.yres, timestamp: 0,
            layout: [{ offset: 0, stride: f.lineStrideBytes }],
          });
          frame?.close(); frame = next;
          lastSeen = performance.now();
        }
        // a sender that went away leaves its last picture for 2 s, then the source shows as lost
        // a connected sender may go quiet (a slide that does not change); that is still live
        entry.state = !frame ? entry.state : receiver.connections() > 0 || performance.now() - lastSeen < 2000 ? 'live' : 'lost';
        // a sender that comes back may have a new address: find it again
        if (entry.state === 'lost' && receiver.connections() === 0 && performance.now() - lastSeen > 5000) { release(); stamp = null; lastSeen = performance.now(); timer = setTimeout(connect, 0); }
      } catch (e) { entry.state = 'lost'; console.error('NDI in', e.message); }
      pulling = false;
    };
    connect();
    entry.pull = pull;
    entry.tally = t => receiver?.tally(t);
    entry.picture = () => frame && entry.state === 'live' ? { image: frame, w: frame.displayWidth, h: frame.displayHeight } : null;
    entry.close = () => { closed = true; clearTimeout(timer); frame?.close(); frame = null; release(); };
  }

  // A video file plays from its start when it goes on air and rests on its first picture otherwise.
  function file(entry, name) {
    const el = document.createElement('video');
    el.crossOrigin = 'anonymous'; el.muted = true; el.preload = 'auto';
    el.src = `sdmedia://media/${name}`;
    el.onloadeddata = () => { entry.state = 'live'; };
    el.onerror = () => { entry.state = 'This video cannot be played'; };
    let on = false, sink = '';
    entry.air = (live, muted, device) => {
      el.loop = entry.source.loop;
      el.muted = !live || muted || !entry.source.sound;
      if (device !== sink && el.setSinkId) { sink = device; el.setSinkId(device).catch(() => {}); }
      if (live === on) return;
      on = live;
      el.currentTime = 0;
      if (live) el.play().catch(e => { entry.state = String(e.message || e); }); else el.pause();
    };
    entry.picture = () => el.readyState >= 2 ? { image: el, w: el.videoWidth, h: el.videoHeight } : null;
    entry.close = () => { el.pause(); el.removeAttribute('src'); el.load(); };
  }

  // Read as bytes: an <img> from a file:// address would taint the canvas and stop every output.
  function still(entry, file) {
    let image = null, closed = false;
    Promise.resolve().then(() => createImageBitmap(new Blob([fs.readFileSync(mediaFile(file))])))
      .then(b => { if (closed) return b.close(); image = b; entry.state = 'live'; })
      .catch(() => { entry.state = 'Picture not found'; });
    entry.picture = () => image && { image, w: image.width, h: image.height };
    entry.close = () => { closed = true; image?.close(); image = null; };
  }

  function create(source) {
    const entry = { state: 'starting', close() {}, picture: () => null };
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
    if (source.type === 'camera') video(entry, { deviceId: { exact: source.device }, ...size });
    else if (source.type === 'screen') video(entry, { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.screen, maxFrameRate: 30 } });
    else if (source.type === 'ndi') { if (grandi) ndi(entry, source.ndi); else entry.state = 'NDI is not available'; }
    else if (source.type === 'image') still(entry, source.file);
    else if (source.type === 'video') file(entry, source.file);
    else if (source.type === 'text' || source.type === 'timer') { entry.state = 'live'; entry.picture = () => ({ paint: true }); }
    else { entry.state = 'live'; entry.picture = () => ({ color: entry.source.color }); }
    return entry;
  }
  const keyOf = s => [s.type, s.device, s.ndi, s.screen, s.file].join('|'); // nothing a repaint picks up

  return {
    findNdi,
    // Opens what is new, closes what is gone; a changed fit or name keeps the source open.
    set(list) {
      for (const [id, e] of open) if (!list.some(s => s.id === id && keyOf(s) === e.key)) { e.close(); open.delete(id); }
      for (const s of list) {
        if (!open.has(s.id)) open.set(s.id, Object.assign(create(s), { key: keyOf(s) }));
        open.get(s.id).source = s;
      }
    },
    tick() { for (const e of open.values()) e.pull?.(); },
    // Draws one source into a box, fitted the way that source is set.
    draw(ctx, id, box) {
      const e = open.get(id), p = e?.picture();
      if (!p) return;
      if (p.paint) return paintText(ctx, box, e.source, countdowns()[id]);
      if (p.color) { ctx.fillStyle = p.color; ctx.fillRect(box.x, box.y, box.w, box.h); return; }
      const r = fitRect(p.w, p.h, box.w, box.h, box.fit || e.source.fit, e.source.crop);
      ctx.save();
      ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();
      ctx.drawImage(p.image, box.x + r.x, box.y + r.y, r.w, r.h);
      ctx.restore();
    },
    tally(program, preview) { for (const [id, e] of open) e.tally?.({ onProgram: program.has(id), onPreview: preview.has(id) }); },
    // Which sources are being seen, so video files start and stop with them.
    air(live, muted, device) { for (const [id, e] of open) e.air?.(live.has(id), muted, device); },
    states: () => Object.fromEntries([...open].map(([id, e]) => [id, e.state])),
    closeAll() { for (const e of open.values()) e.close(); open.clear(); },
  };
}

module.exports = { createSources };
