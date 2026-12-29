// The mixer: a hidden window that opens every source once and renders every picture there is:
// Program, clean, Preview, multiview and single sources. It sends NDI and Syphon itself, draws
// the display output window, and streams the interface's monitors. Only ever loads local files.
const { ipcRenderer } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const { layers, sceneFor, sourcesIn, onAir, sheet, createFade } = require('../switcher');
const { createPhones } = require('./phones');
const { fitRect } = require('../fit');
const { createInk } = require('./ink');
const { createEncoder } = require('./encoder');
const { createSources } = require('./sources');

const FPS = 30;
const NDI_SIZES = { '720': [1280, 720], '1080': [1920, 1080], '4k': [3840, 2160] };
const MONITOR = { program: [1280, 720], preview: [640, 360], multiview: [1280, 360], phones: [1280, 720] };

async function run() {
  let grandi = null, ndiError = '';
  try {
    grandi = (await import(pathToFileURL(require.resolve('grandi')).href)).default;
    if (!grandi.isSupportedCPU()) throw new Error('NDI is not supported on this computer');
    grandi.initialize();
  } catch (e) { ndiError = String(e.message || e); grandi = null; }
  const syphon = require('../../syphon');
  // Beam's join code, team board and quiz screen are drawn by the same code its own dashboard uses.
  const stage = await import(pathToFileURL(path.join(__dirname, '../../beam/public/stage-draw.js')).href);
  const phones = createPhones({ send: m => ipcRenderer.send('mixer:beam', m) });
  let beamScreen = new Map(); // this tick's team or quiz pictures, by width
  let qr = null, qrSource = '';

  let config = null, mediaDir = '';
  const ink = createInk();
  const names = new Set(); // every output name this run, so none of them is offered as a source
  const sources = createSources({ grandi, mediaFile: f => path.join(mediaDir, f), ownNames: () => [...names], countdowns: () => config.countdowns });
  let logo = null, logoSource = '';
  const canvases = new Map(); // bus name -> canvas, kept from tick to tick
  const canvas = (name, w, h) => {
    let c = canvases.get(name);
    if (!c) canvases.set(name, c = document.createElement('canvas'));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c;
  };
  const fades = { program: null };

  // The drawing area: all of the frame, or a half or third strip of it.
  const strip = (w) => {
    const frac = config.area.frac, sw = Math.round(w * frac);
    return { w: sw, x: frac >= 1 || config.area.side === 'left' ? 0 : config.area.side === 'right' ? w - sw : Math.round((w - sw) / 2) };
  };

  function scene(ctx, ref, x, w, h) {
    ctx.fillStyle = '#000';
    ctx.fillRect(x, 0, w, h);
    for (const l of layers(sceneFor(ref, config.show.scenes), w, h)) if (l.source) draw(ctx, l.source, { ...l, x: x + l.x });
  }

  // One picture into a box: a saved source, a phone's camera, or the Beam screen.
  function draw(ctx, id, box) {
    if (id !== 'beam' && !id.startsWith('phone:')) return sources.draw(ctx, id, box);
    const p = id === 'beam' ? drawBeamScreen(ctx.canvas.width) : phones.picture(id.slice(6));
    if (p) fitted(ctx, p, box, id === 'beam' ? 'contain' : box.fit || 'cover');
  }
  function fitted(ctx, p, box, fit) {
    const r = fitRect(p.w, p.h, box.w, box.h, fit, 'center');
    ctx.save();
    ctx.beginPath(); ctx.rect(box.x, box.y, box.w, box.h); ctx.clip();
    ctx.drawImage(p.image, box.x + r.x, box.y + r.y, r.w, r.h);
    ctx.restore();
  }
  // Drawn at the size of the picture it goes into, so quiz text stays sharp.
  function drawBeamScreen(w) {
    const b = config.beam;
    if (!b?.stage || b.stage.appMode === 'show') return null;
    if (!beamScreen.has(w)) {
      const c = canvas(`beam-screen@${w}`, w, Math.round(w * 9 / 16)), g = c.getContext('2d');
      g.setTransform(w / stage.NDI_W, 0, 0, w / stage.NDI_W, 0, 0);
      stage.useStage(g, b.stage, null);
      stage.drawNdiStage();
      beamScreen.set(w, { image: c, w: c.width, h: c.height });
    }
    return beamScreen.get(w);
  }
  // The join code goes over the finished picture, under the ink.
  // It stays inside the drawing area, so a half or third strip sent on its own still carries it.
  function joinCode(ctx, area, h) {
    const b = config.beam;
    if (!b || b.qr.mode === 'off' || !qr) return;
    const k = h / stage.NDI_H, full = b.qr.mode === 'full';
    const spare = area.w - stage.NDI_W * k; // negative in a strip
    const x = area.x + (full ? spare / 2 : /r$/.test(b.qr.qrCorner) ? spare : 0);
    ctx.save();
    ctx.beginPath(); ctx.rect(area.x, 0, area.w, h); ctx.clip();
    if (full) { ctx.fillStyle = '#000'; ctx.fillRect(area.x, 0, area.w, h); }
    ctx.translate(x, 0);
    ctx.scale(k, k);
    stage.useStage(ctx, b.qr, qr);
    if (full) stage.drawNdiQrFull();
    else stage.drawNdiQrCorner();
    ctx.restore();
  }

  // Every phone camera in a grid, to choose from.
  function phoneSheet(ctx, w, h) {
    ctx.fillStyle = '#171717';
    ctx.fillRect(0, 0, w, h);
    const list = phones.live(), { cols, rows } = sheet(list.length), cw = w / cols, ch = h / rows;
    const onAir = used(config.show.program), next = used(config.show.preview);
    list.forEach((m, i) => {
      const box = { x: (i % cols) * cw + 2, y: Math.floor(i / cols) * ch + 2, w: cw - 4, h: ch - 4 };
      ctx.fillStyle = '#000';
      ctx.fillRect(box.x, box.y, box.w, box.h);
      fitted(ctx, phones.picture(m.id), box, 'contain');
      label(ctx, m.name || `Phone ${m.index}`, box, ch);
      tallyBox(ctx, box, ch, onAir.has('phone:' + m.id) ? '#ef4444' : next.has('phone:' + m.id) ? '#22c55e' : '');
    });
  }
  function label(ctx, text, box, ch) {
    ctx.fillStyle = 'rgba(0,0,0,.65)';
    ctx.fillRect(box.x, box.y + box.h - ch / 7, box.w, ch / 7);
    ctx.fillStyle = '#fff';
    ctx.font = `${Math.round(ch / 11)}px system-ui`;
    ctx.fillText(text, box.x + 6, box.y + box.h - ch / 25, box.w - 12);
  }
  function tallyBox(ctx, box, ch, color) {
    if (color) { ctx.strokeStyle = color; ctx.lineWidth = Math.max(3, ch / 45); ctx.strokeRect(box.x, box.y, box.w, box.h); }
  }

  // Draws one bus for this tick. Each is drawn at most once however many outputs use it.
  let drawn = new Set(), fade = null, now = 0, step = 0;
  function bus(name, w, h) {
    const key = `${name}@${w}`;
    const c = canvas(key, w, h);
    if (drawn.has(key)) return c;
    drawn.add(key);
    const ctx = c.getContext('2d');
    const area = strip(w);
    if (name === 'multiview') return multiview(ctx, w, h), c;
    if (name === 'override') return override(ctx, w, h), c;
    ctx.clearRect(0, 0, w, h);
    if (name === 'program' || name === 'clean') {
      scene(ctx, fade.from, area.x, area.w, h);
      if (fade.mix < 1) {
        // the incoming scene over the outgoing one at `mix` opacity is an exact crossfade
        const over = canvas(`over@${w}`, w, h), o = over.getContext('2d');
        o.clearRect(0, 0, w, h);
        scene(o, fade.to, area.x, area.w, h);
        ctx.globalAlpha = fade.mix;
        ctx.drawImage(over, 0, 0);
        ctx.globalAlpha = 1;
      }
      joinCode(ctx, area, h);
      if (name === 'program') ink.paint(ctx, area.x, 0, area.w, h, step);
    } else scene(ctx, name === 'preview' ? config.show.preview : name, area.x, area.w, h);
    return c;
  }

  // Black, the logo or a test pattern over everything an output shows. Program is left as it was.
  function override(ctx, w, h) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    if (config.override === 'logo' && logo) {
      const r = fitRect(logo.width, logo.height, w / 2, h / 2, 'contain', 'center');
      ctx.drawImage(logo, w / 4 + r.x, h / 4 + r.y, r.w, r.h);
    } else if (config.override === 'test') {
      ['#ffffff', '#ffff00', '#00ffff', '#00ff00', '#ff00ff', '#ff0000', '#0000ff', '#000000'].forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(i * w / 8, 0, w / 8 + 1, h * 0.75); });
      ctx.strokeStyle = '#fff'; ctx.lineWidth = h / 270;
      ctx.strokeRect(h / 40, h / 40, w - h / 20, h - h / 20); // the edge shows whether a screen crops
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = `${Math.round(h / 16)}px system-ui`;
      ctx.fillText(`${config.name}  ${w}×${h}`, w / 2, h * 0.89);
      ctx.textAlign = 'start';
    }
  }

  // Up to eight sources in a 4×2 grid, red around what is on Program and green around Preview.
  const used = ref => new Set(sourcesIn(ref, config.show.scenes));
  // During a fade both sides are on air.
  const onAirNow = () => new Set([...used(config.show.program), ...used(fade.from)]);
  function multiview(ctx, w, h) {
    const onAir = onAirNow(), next = used(config.show.preview);
    ctx.fillStyle = '#171717';
    ctx.fillRect(0, 0, w, h);
    const cw = w / 4, ch = Math.min(h / 2, cw * 9 / 16), top = (h - 2 * ch) / 2; // cells stay 16:9
    config.show.sources.slice(0, 8).forEach((s, i) => {
      const box = { x: (i % 4) * cw + 2, y: top + Math.floor(i / 4) * ch + 2, w: cw - 4, h: ch - 4 };
      ctx.fillStyle = '#000';
      ctx.fillRect(box.x, box.y, box.w, box.h);
      sources.draw(ctx, s.id, box);
      label(ctx, s.name, box, ch);
      tallyBox(ctx, box, ch, onAir.has(s.id) ? '#ef4444' : next.has(s.id) ? '#22c55e' : '');
    });
  }

  // ---------- outputs ----------
  let ndi = null, syph = null, display = null;
  const errors = { ndi: '', syphon: '', display: '' };

  async function setNdi(want) {
    const key = want ? `${want.name}|${want.size}` : '';
    if ((ndi?.key || '') === key) return;
    ndi?.close(); ndi = null; errors.ndi = '';
    if (!want) return;
    if (!grandi) { errors.ndi = ndiError; return; }
    const [w, h] = NDI_SIZES[want.size] || NDI_SIZES['1080'];
    const out = ndi = { key, w, h, sender: null, encoder: null, close() { this.encoder?.close(); this.sender?.destroy(); } };
    try {
      const sender = await grandi.send({ name: want.name, clockVideo: false });
      if (ndi !== out) return sender.destroy();
      out.sender = sender;
      names.add(sender.sourceName());
      out.encoder = createEncoder((bytes, mode, xres, yres) => sender.video({
        xres, yres, frameRateN: FPS, frameRateD: 1, pictureAspectRatio: xres / yres,
        fourCC: mode === 'rgba' ? grandi.FourCC.RGBA : grandi.FourCC.UYVY, frameFormatType: grandi.FrameType.Progressive,
        lineStrideBytes: xres * (mode === 'rgba' ? 4 : 2), data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      }));
    } catch (e) { errors.ndi = String(e.message || e); }
  }

  function setSyphon(want) {
    const name = want?.name || '';
    if ((syph?.name || '') === name) return;
    if (syph) { syph.encoder.close(); syphon.stop(); syph = null; }
    errors.syphon = '';
    if (!name) return;
    const r = syphon.start(name);
    if (!r.ok) { errors.syphon = r.error; return; }
    syph = { name, encoder: createEncoder((bytes, _mode, w, h) => syphon.publish(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), w, h)) };
  }

  // The window is opened from here, so it shares this process and takes pictures with drawImage.
  function setDisplay(target) {
    if ((display?.target || '') === (target || '')) return;
    display?.win.close(); display = null; errors.display = '';
    if (!target) return;
    const win = window.open('about:blank', `sd-output:${target}`);
    if (!win) { errors.display = 'The output window could not be opened'; return; }
    display = { target, win, el: null };
  }

  // The new window may swap its first blank document for another, so the canvas is (re)placed when missing.
  function canvasIn(win) {
    if (display.el?.isConnected && display.el.ownerDocument === win.document) return display.el;
    if (!win.document.body) return null;
    win.document.title = 'Screen Display Output';
    win.document.body.style.cssText = 'margin:0;background:#000;overflow:hidden;cursor:none';
    const el = win.document.createElement('canvas');
    el.style.cssText = 'width:100vw;height:100vh;object-fit:contain;display:block';
    win.document.body.replaceChildren(el);
    return (display.el = el);
  }

  // ---------- monitors in the interface (a local WebRTC connection, never off this computer) ----------
  let pc = null;
  const monitors = {};
  async function connectMonitors() {
    pc?.close();
    const peer = pc = new RTCPeerConnection({ iceServers: [] });
    const order = [];
    for (const [name, [w, h]] of Object.entries(MONITOR)) {
      monitors[name] ||= canvas(`monitor-${name}`, w, h);
      monitors[name].getContext('2d');
      const sender = peer.addTrack(monitors[name].captureStream(FPS).getVideoTracks()[0]);
      order.push([name, sender]);
    }
    peer.onicecandidate = e => e.candidate && ipcRenderer.send('mixer:signal', { ice: e.candidate.toJSON() });
    await peer.setLocalDescription(await peer.createOffer());
    if (peer !== pc) return;
    ipcRenderer.send('mixer:signal', { offer: peer.localDescription.toJSON(), tracks: peer.getTransceivers().map((t, i) => [t.mid, order[i][0]]) });
    for (const [, sender] of order) {
      const p = sender.getParameters();
      p.degradationPreference = 'maintain-resolution';
      if (p.encodings?.[0]) p.encodings[0].maxBitrate = 8e6;
      sender.setParameters(p).catch(() => {});
    }
  }
  ipcRenderer.on('mixer:signal', (_e, m) => {
    if (m.restart) connectMonitors();
    else if (m.answer) pc?.setRemoteDescription(m.answer).catch(() => {});
    else if (m.ice) pc?.addIceCandidate(m.ice).catch(() => {});
  });

  // ---------- the clock ----------
  let last = performance.now(), ticks = 0;
  function render() {
    now = performance.now(); step = now - last; last = now;
    if (!config) return;
    drawn = new Set();
    beamScreen.clear();
    fade = fades.program.at(now);
    sources.tick();
    const [w, h] = NDI_SIZES[config.ndiSize] || NDI_SIZES['1080'];
    const route = r => config.override ? 'override' : config.show.routes[r];
    const shown = ['display', 'ndi', 'syphon'].filter(k => ({ display, ndi, syphon: syph })[k]).map(k => config.show.routes[k]);
    sources.air(onAir(config.show, fade.mix < 1 ? fade.from : config.show.program, shown), !!config.override, config.sound);

    if (ndi?.encoder) {
      const name = route('ndi');
      ndi.encoder.frame(bus(name, ndi.w, ndi.h), config.area.frac < 1 && name !== 'multiview' && name !== 'override' ? 'rgba' : 'uyvy');
    }
    if (syph) {
      const name = route('syphon'), full = bus(name, w, h), area = name === 'multiview' || name === 'override' ? { x: 0, w } : strip(w);
      const cut = canvas('syphon', area.w, h), c = cut.getContext('2d');
      c.clearRect(0, 0, area.w, h);
      c.drawImage(full, area.x, 0, area.w, h, 0, 0, area.w, h);
      syph.encoder.frame(cut, 'bgra');
    }
    if (display) {
      const el = display.win.closed ? (display = null) : canvasIn(display.win);
      if (el) {
        const full = bus(route('display'), w, h);
        if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
        const d = el.getContext('2d');
        d.clearRect(0, 0, w, h);
        d.drawImage(full, 0, 0);
      }
    }
    // the interface draws the ink itself, so it and the phones get Program without it
    for (const [name, [mw, mh]] of Object.entries(MONITOR)) {
      const c = monitors[name];
      if (!c || (name === 'phones' && !config.beam?.phonesView)) continue;
      if (name === 'phones') { if (ticks % 3 === 0) phoneSheet(c.getContext('2d'), mw, mh); continue; } // 10 a second is plenty
      const g = c.getContext('2d');
      g.clearRect(0, 0, mw, mh);
      g.drawImage(bus(name === 'program' ? (config.override ? 'override' : 'clean') : name, mw, mh), 0, 0);
    }

    if (++ticks % 15 === 0) {
      sources.tally(onAirNow(), used(config.show.preview));
      ipcRenderer.send('mixer:status', {
        sources: sources.states(), errors: { ...errors }, phones: phones.states(), sheet: phones.live().map(m => m.id),
        ndi: ndi?.sender ? { name: ndi.sender.sourceName(), clients: ndi.sender.connections(), dropped: ndi.encoder.dropped } : null,
        syphon: !!syph, display: display?.target || '',
      });
    }
  }
  // A timer, not animation frames: the window is hidden. It catches up rather than drifting.
  let next = performance.now();
  (function clock() {
    const t = performance.now();
    if (t >= next) { next = Math.max(next + 1000 / FPS, t); try { render(); } catch (e) { console.error(e); } }
    setTimeout(clock, 4);
  })();

  ipcRenderer.on('mixer:config', (_e, c) => {
    const before = config;
    config = c; mediaDir = c.mediaDir;
    // Only a take fades. Anything else that moves Program (a deleted scene) is immediate.
    if (!fades.program) fades.program = createFade(c.show.program);
    else if (c.take.n !== before.take.n) fades.program.go(c.show.program, c.take.ms, performance.now());
    else if (c.show.program !== before.show.program) fades.program.go(c.show.program, 0, performance.now());
    sources.set(c.show.sources);
    if (c.logo !== logoSource) {
      logoSource = c.logo; logo = null;
      if (c.logo) { const image = new Image(); image.onload = () => { if (logoSource === c.logo) logo = image; }; image.src = c.logo; }
    }
    const code = c.beam?.qrImage || '';
    if (code !== qrSource) {
      qrSource = code; qr = null;
      if (code) { const image = new Image(); image.onload = () => { if (qrSource === code) qr = image; }; image.src = code; }
    }
    setNdi(c.outputs.ndi);
    setSyphon(c.outputs.syphon);
    setDisplay(c.outputs.display);
  });
  ipcRenderer.on('mixer:ink', (_e, m) => ink.message(m));
  ipcRenderer.on('mixer:beam', (_e, m) => {
    if (m.offer) phones.offer(m.offer);
    else if (m.devices) phones.set(m.devices, m.video);
  });
  const look = async () => {
    if (grandi) { try { ipcRenderer.send('mixer:ndi-sources', await sources.findNdi()); } catch { /* the network can come and go */ } }
    setTimeout(look, 2000);
  };
  look();
  addEventListener('beforeunload', () => { phones.closeAll(); sources.closeAll(); ndi?.close(); setSyphon(null); display?.win.close(); });
  ipcRenderer.send('mixer:ready');
}

// the display window shares this preload; only the mixer page itself runs it
addEventListener('DOMContentLoaded', () => location.protocol === 'file:' && run().catch(e => ipcRenderer.send('mixer:status', { fatal: String(e.message || e) })));
