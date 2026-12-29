// The Canvas behavior of 1.x (canvas.js) without its page: strokes, pens, camera, MIDI and the
// phone remote. The interface renders `state` and calls set() / run(). Drawing happens in a
// fixed 1920×1080 frame, so pens look the same however large the monitor is on screen.
export const PENS = [
  { name: 'Red marker', color: '#ff3b30', width: 6, alpha: 1, cap: 'round' },
  { name: 'Highlighter', color: '#ffe600', width: 30, alpha: 0.4, cap: 'butt' },
  { name: 'White chalk', color: '#ffffff', width: 5, alpha: 0.95, cap: 'round' },
  { name: 'Neon cyan', color: '#00e5ff', width: 5, alpha: 1, cap: 'round', glow: 18 },
  { name: 'Green pen', color: '#34c759', width: 4, alpha: 1, cap: 'round' },
  { name: 'Blue brush', color: '#0a84ff', width: 16, alpha: 0.9, cap: 'round' },
  { name: 'Black pen', color: '#000000', width: 5, alpha: 1, cap: 'round' },
  { name: 'Custom', color: '#ff00ff', width: 5, alpha: 1, cap: 'round', custom: true },
  { name: 'Eraser', color: '#9a9a9a', width: 30, alpha: 1, cap: 'round', eraser: true },
];
const CUSTOM = PENS.findIndex(p => p.custom);
const ERASER = PENS.findIndex(p => p.eraser);
export const WEB_TOOLS = [
  ['custom', 'Custom color'], ['size', 'Size'], ['undo', 'Undo'], ['clear', 'Clear'],
  ['hide', 'Hide / show drawing'], ['penOnly', 'Pencil only'], ['fullscreen', 'Fullscreen'], ['hideBar', 'Hide toolbar'],
];
// [id, label, default MIDI note]
export const ACTIONS = [
  ['clear', 'Clear drawing', 60], ['toggleHide', 'Hide / show', 61], ['hide', 'Hide only', null], ['show', 'Show only', null],
  ['cut', 'Cut', null], ['fade', 'Fade', null], ['go', 'Go (next cue)', null], ['back', 'Back (previous cue)', null], ['black', 'Black on / off', null], ['spotlight', 'Spotlight on / off', null], ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ['scene' + n, `Scene ${n} to Preview`, null]),
  ['nextPen', 'Next pen', 62], ['prevPen', 'Previous pen', 63], ['undo', 'Undo stroke', 70],
  ...PENS.map((p, i) => ['pen' + i, `Pen ${i + 1}: ${p.name}`, i < 6 ? 64 + i : null]),
];
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = n => n == null ? 'unassigned' : `${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1} (${n})`;

const W = 1920, H = 1080;
const HEX = /^#[0-9a-f]{6}$/i;
const inRange = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi;
const MAX_REMOTE_PTS = 20000;
const r4 = v => Math.round(v * 1e4) / 1e4;
const newPin = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');

// els: { frame, strip, video, committed, live }. bridge: the preload's window.show.
export function createCanvas(els, bridge, saved, onChange) {
  const { screen, frame, strip, video, committed, live } = els; // video: the mixer's Program picture, without ink
  const cctx = committed.getContext('2d'), lctx = live.getContext('2d');
  const get = (k, d) => saved[k] === undefined ? d : saved[k];
  const all = PENS.map((_, i) => i), tools = WEB_TOOLS.map(t => t[0]);
  const keep = (list, from) => { const on = Array.isArray(list) ? from.filter(x => list.includes(x)) : from; return on; };

  const state = {
    pen: get('pen', 0), size: get('size', 1), customColor: get('customColor', PENS[CUSTOM].color), notify: get('notify', true),
    midiMap: get('midiMap', null) || Object.fromEntries(ACTIONS.map(a => [a[0], a[2]])), midiIn: get('midiIn', 'all'),
    areaWidth: get('areaWidth', 1), areaSide: get('areaSide', 'left'),
    remoteOn: get('remoteOn', false), remotePort: get('remotePort', 8787), remotePin: '', pinSet: get('pinSet', false), remoteSecure: false,
    notesSide: get('notesSide', 'right'), webPens: keep(get('webPens'), all), webTools: keep(get('webTools'), tools),
    hidden: false, midiInputs: [], midiStatus: '', learning: null, lastNote: null,
    viewers: 0, remoteStatus: '', urls: [], qr: '', toast: '', shape: '', spot: false,
  };
  let spotAt = null; // where the spotlight is, in frame pixels
  if (!state.webPens.length) state.webPens = all;

  let areaW = W, areaH = H, scale = 1;
  let strokes = [], strokeSeq = 0, lastTap = null, rafPending = false, toastTimer;
  const active = new Map(); // pointerId, or a remote stroke id -> stroke
  const rmt = { ws: null, token: null, retry: null, viewers: new Set(), peers: new Map(), run: 0 };
  let stream = null, midiAccess = null, disposed = false;
  let beamMidi = null; // Beam also hears the input, for clock and note flashes

  const changed = () => onChange({ ...state });
  const persist = (k, v) => bridge.setCanvas(k, v);
  const toast = msg => {
    if (!state.notify) return;
    state.toast = msg; changed();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { state.toast = ''; changed(); }, 1200);
  };

  // ---------- drawing ----------
  function drawStroke(ctx, s, preview) {
    const p = s.pts;
    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.lineCap = s.cap; ctx.lineJoin = 'round';
    ctx.strokeStyle = ctx.fillStyle = s.color;
    ctx.globalAlpha = s.alpha; ctx.lineWidth = s.width;
    if (s.erase) {
      if (preview) { ctx.strokeStyle = ctx.fillStyle = '#fff'; ctx.globalAlpha = 0.35; }
      else ctx.globalCompositeOperation = 'destination-out';
    }
    if (s.glow) { ctx.shadowColor = s.color; ctx.shadowBlur = s.glow * scale; }
    if (p.length === 1) { ctx.beginPath(); ctx.arc(p[0].x, p[0].y, s.width / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.beginPath(); ctx.moveTo(p[0].x, p[0].y);
      for (let i = 1; i < p.length - 1; i++) ctx.quadraticCurveTo(p[i].x, p[i].y, (p[i].x + p[i + 1].x) / 2, (p[i].y + p[i + 1].y) / 2);
      ctx.lineTo(p[p.length - 1].x, p[p.length - 1].y);
      ctx.stroke();
    }
    ctx.restore();
  }
  // erasing happens live: each new segment is cut out of the committed canvas immediately
  function eraseSegment(s, a, b) {
    cctx.save();
    cctx.setTransform(scale, 0, 0, scale, 0, 0);
    cctx.globalCompositeOperation = 'destination-out';
    cctx.lineCap = cctx.lineJoin = 'round';
    cctx.lineWidth = s.width; cctx.fillStyle = cctx.strokeStyle = '#000';
    cctx.beginPath();
    if (b) { cctx.moveTo(a.x, a.y); cctx.lineTo(b.x, b.y); cctx.stroke(); }
    else { cctx.arc(a.x, a.y, s.width / 2, 0, Math.PI * 2); cctx.fill(); }
    cctx.restore();
  }
  function redraw() {
    cctx.clearRect(0, 0, committed.width, committed.height);
    for (const s of strokes) drawStroke(cctx, s);
    scheduleLive();
  }
  function scheduleLive() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      lctx.clearRect(0, 0, live.width, live.height);
      if (spotAt) {
        lctx.fillStyle = 'rgba(0,0,0,.6)';
        lctx.beginPath(); lctx.rect(0, 0, live.width, live.height);
        lctx.arc(spotAt.x * scale, spotAt.y * scale, areaH * 0.16 * scale, 0, Math.PI * 2);
        lctx.fill('evenodd');
      }
      for (const s of active.values()) drawStroke(lctx, s, true);
    });
  }

  // Places the drawing strip inside the 16:9 frame and sizes its canvases to the screen.
  function layout() {
    areaW = Math.round(W * state.areaWidth);
    const left = state.areaWidth >= 1 || state.areaSide === 'left' ? 0 : state.areaSide === 'right' ? W - areaW : Math.round((W - areaW) / 2);
    strip.style.left = `${left / W * 100}%`; strip.style.width = `${areaW / W * 100}%`;
    const width = Math.max(1, Math.round(strip.clientWidth * devicePixelRatio));
    scale = width / areaW;
    for (const c of [committed, live]) { c.width = width; c.height = Math.max(1, Math.round(areaH * scale)); }
    redraw();
  }
  const resized = new ResizeObserver(layout);
  resized.observe(frame);

  const toFrame = e => {
    const r = strip.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width * areaW, y: (e.clientY - r.top) / r.height * areaH };
  };

  const spotMsg = () => spotAt && [r4(spotAt.x / areaW), r4(spotAt.y / areaH)];
  function moveSpot(at) { spotAt = at; send({ t: 'spot', v: spotMsg() }); scheduleLive(); }

  // A shape is a stroke through fixed points, sent when you let go. A corner is repeated so the curve stays sharp.
  function shapePoints(kind, a, b) {
    const corner = p => [p, p, p];
    if (kind === 'line') return [a, b];
    if (kind === 'box') return [a, ...corner({ x: b.x, y: a.y }), ...corner(b), ...corner({ x: a.x, y: b.y }), a];
    if (kind === 'circle') return Array.from({ length: 49 }, (_, i) => ({ x: (a.x + b.x) / 2 + Math.cos(i / 24 * Math.PI) * (b.x - a.x) / 2, y: (a.y + b.y) / 2 + Math.sin(i / 24 * Math.PI) * (b.y - a.y) / 2 }));
    const angle = Math.atan2(b.y - a.y, b.x - a.x), head = Math.min(60, Math.hypot(b.x - a.x, b.y - a.y) / 3);
    const wing = side => ({ x: b.x - Math.cos(angle + side) * head, y: b.y - Math.sin(angle + side) * head });
    return [a, ...corner(b), ...corner(wing(0.5)), ...corner(b), wing(-0.5)];
  }

  const down = e => {
    if (e.button > 0 && e.pointerType === 'mouse') return;
    if (state.spot) return moveSpot(toFrame(e));
    const now = performance.now();
    if (lastTap && lastTap.n >= 2 && now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
      lastTap = null;
      return clearInk();
    }
    if (state.hidden) setHidden(false);
    const pen = PENS[state.pen];
    const s = {
      color: state.pen === CUSTOM ? state.customColor : pen.color, width: pen.width * state.size, alpha: pen.alpha, cap: pen.cap,
      glow: pen.glow || 0, erase: !!pen.eraser, pts: [toFrame(e)], t0: now, len: 0, id: 'h' + (++strokeSeq),
    };
    if (state.shape && !s.erase) s.shape = state.shape;
    active.set(e.pointerId, s);
    if (!s.shape) send({ t: 'ss', ...head(s), p: flat(s.pts) });
    if (s.erase) eraseSegment(s, s.pts[0]);
    strip.setPointerCapture(e.pointerId);
    scheduleLive();
  };
  const move = e => {
    if (state.spot) return moveSpot(toFrame(e));
    const s = active.get(e.pointerId);
    if (!s) return;
    if (s.shape) {
      const from = s.pts[0], to = toFrame(e);
      s.len = Math.hypot(to.x - from.x, to.y - from.y);
      s.pts = s.len ? shapePoints(s.shape, from, to) : [from];
      return scheduleLive();
    }
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    const from = s.pts.length;
    for (const ev of (events.length ? events : [e])) {
      const last = s.pts[s.pts.length - 1], pt = toFrame(ev);
      const d = Math.hypot(pt.x - last.x, pt.y - last.y);
      if (d < 1) continue;
      s.len += d;
      s.pts.push(pt);
      if (s.erase) eraseSegment(s, last, pt);
    }
    if (s.pts.length > from) send({ t: 'sp', id: s.id, p: flat(s.pts.slice(from)) });
    if (!s.erase) scheduleLive();
  };
  const up = e => {
    const s = active.get(e.pointerId);
    if (!s) return;
    active.delete(e.pointerId);
    const now = performance.now();
    if (e.type === 'pointerup' && s.len * strip.clientWidth / areaW < 10 && now - s.t0 < 250) {
      const chained = lastTap && now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40;
      lastTap = { t: now, x: e.clientX, y: e.clientY, n: chained ? lastTap.n + 1 : 1 };
    } else lastTap = null;
    if (s.shape) {
      if (s.pts.length < 2) return scheduleLive(); // a tap draws no shape
      send({ t: 'ss', ...head(s), p: flat(s.pts) });
    }
    strokes.push(s);
    if (!s.erase) drawStroke(cctx, s);
    scheduleLive();
    send({ t: 'se', id: s.id });
  };

  // ---------- commands ----------
  function clearInk() {
    strokes = []; active.clear();
    cctx.clearRect(0, 0, committed.width, committed.height);
    lctx.clearRect(0, 0, live.width, live.height);
    send({ t: 'clear' });
    toast('Cleared');
  }
  function undo() {
    const s = strokes.pop();
    redraw();
    if (s) send({ t: 'undo', id: s.id });
    toast('Undo');
  }
  function setHidden(h) {
    state.hidden = h;
    send({ t: 'hidden', v: h });
    changed();
    toast(h ? 'Drawing hidden' : 'Drawing shown');
  }
  function setPen(i) {
    state.pen = (i + PENS.length) % PENS.length;
    persist('pen', state.pen);
    changed();
    toast('Pen: ' + PENS[state.pen].name);
  }
  let locked = false; // the Live view: cut and fade become Go, and scenes cannot be picked
  function run(id) {
    if (locked && (id === 'cut' || id === 'fade')) id = 'go';
    else if (locked && id.startsWith('scene')) return;
    if (id === 'cut' || id === 'fade') bridge.act({ t: id });
    else if (id === 'go' || id === 'back') bridge.act({ t: id });
    else if (id === 'black') bridge.panic('black');
    else if (id === 'spotlight') { state.spot = !state.spot; if (state.spot && state.hidden) setHidden(false); moveSpot(state.spot ? { x: areaW / 2, y: areaH / 2 } : null); changed(); }
    else if (id.startsWith('scene')) bridge.act({ t: 'scene', n: +id.slice(5) });
    else if (id === 'clear') clearInk();
    else if (id === 'undo') undo();
    else if (id === 'toggleHide') setHidden(!state.hidden);
    else if (id === 'hide') setHidden(true);
    else if (id === 'show') setHidden(false);
    else if (id === 'nextPen') setPen(state.pen + 1);
    else if (id === 'prevPen') setPen(state.pen - 1);
    else if (id === 'eraser') setPen(ERASER);
    else if (id.startsWith('pen') && PENS[+id.slice(3)]) setPen(+id.slice(3));
  }

  // ---------- outputs and remote messages ----------
  const flat = pts => pts.flatMap(p => [r4(p.x / areaW), r4(p.y / areaH)]);
  const head = s => ({ id: s.id, c: s.color, w: r4(s.width / areaW), a: s.alpha, cap: s.cap, g: r4(s.glow / areaW), e: s.erase ? 1 : 0 });
  // The mixer's picture is a whole frame. A strip shows its part of it: cover, held to that side.
  const bg = () => ({ mode: 'camera', color: '#000000', fit: state.areaWidth < 1 ? 'crop' : 'contain', crop: state.areaSide });
  const area = () => ({ w: W, h: H, frac: state.areaWidth, side: state.areaSide });
  const web = () => ({ pens: [...state.webPens], tools: [...state.webTools] });
  const snapshot = () => {
    const enc = (s, open) => ({ ...head(s), p: flat(s.pts), open });
    return {
      t: 'state', spot: spotMsg() || null, view: { w: areaW, h: areaH }, area: area(), bg: bg(), hidden: state.hidden, notesSide: state.notesSide, web: web(),
      strokes: [...strokes.map(s => enc(s, 0)), ...[...active.values()].map(s => enc(s, 1))],
    };
  };
  function send(m) {
    if (!m.to) {
      const { except, ...rest } = m;
      bridge.mirror(rest);
    }
    if (rmt.ws && rmt.ws.readyState === 1 && (rmt.viewers.size || m.to)) rmt.ws.send(JSON.stringify(m));
  }
  const sendSettings = () => send({ t: 'settings', view: { w: areaW, h: areaH }, bg: bg(), notesSide: state.notesSide, web: web() });
  const sendOutputs = () => bridge.mirror(snapshot());
  bridge.onOutputsReady(() => { if (!disposed) sendOutputs(); });

  // --- remote input (untrusted: validate everything) ---
  function points(s, list) {
    const out = [];
    if (!Array.isArray(list) || list.length % 2) return out;
    for (let i = 0; i < list.length; i += 2) {
      if (!inRange(list[i], -0.5, 1.5) || !inRange(list[i + 1], -0.5, 1.5)) continue;
      if (s.pts.length >= MAX_REMOTE_PTS) break;
      const pt = { x: list[i] * areaW, y: list[i + 1] * areaH };
      const last = s.pts[s.pts.length - 1];
      if (last) {
        if (Math.hypot(pt.x - last.x, pt.y - last.y) < 1) continue;
        s.len += Math.hypot(pt.x - last.x, pt.y - last.y);
        if (s.erase) eraseSegment(s, last, pt);
      }
      s.pts.push(pt);
      out.push(list[i], list[i + 1]);
    }
    return out;
  }
  function finish(id) {
    const s = active.get(id);
    if (!s) return;
    active.delete(id);
    strokes.push(s);
    if (!s.erase) drawStroke(cctx, s);
    scheduleLive();
    send({ t: 'se', id, except: id.split('.')[0] });
  }
  const viewers = () => { state.viewers = rmt.viewers.size; changed(); };
  function onMessage(m) {
    if (!m || typeof m !== 'object') return;
    const from = m.from, mine = typeof m.id === 'string' && m.id.startsWith(from + '.');
    switch (m.t) {
      case 'join': rmt.viewers.add(m.id); send({ to: m.id, ...snapshot() }); viewers(); break;
      case 'leave':
        rmt.viewers.delete(m.id);
        closePeer(m.id);
        for (const id of [...active.keys()]) if (typeof id === 'string' && id.startsWith(m.id + '.')) finish(id);
        viewers();
        break;
      case 'ss': {
        if (!mine || m.id.length > 40 || active.has(m.id)) return;
        if (!HEX.test(m.c) || !inRange(m.w, 0, 0.25) || !inRange(m.a, 0, 1) || !inRange(m.g || 0, 0, 0.1)) return;
        if (m.cap !== 'round' && m.cap !== 'butt') return;
        if (state.hidden) setHidden(false);
        const s = { id: m.id, color: m.c, width: m.w * areaW, alpha: m.a, cap: m.cap, glow: (m.g || 0) * areaW, erase: !!m.e, pts: [], t0: 0, len: 0 };
        const p = points(s, m.p);
        if (!s.pts.length) return;
        active.set(s.id, s);
        if (s.erase) eraseSegment(s, s.pts[0]);
        scheduleLive();
        send({ t: 'ss', id: s.id, c: s.color, w: m.w, a: s.alpha, cap: s.cap, g: m.g || 0, e: m.e ? 1 : 0, p, except: from });
        break;
      }
      case 'sp': {
        const s = mine ? active.get(m.id) : null;
        if (!s) return;
        const p = points(s, m.p);
        if (!p.length) return;
        if (!s.erase) scheduleLive();
        send({ t: 'sp', id: s.id, p, except: from });
        break;
      }
      case 'se': if (mine) finish(m.id); break;
      case 'cmd': if (['clear', 'undo', 'hide', 'show'].includes(m.c)) run(m.c); break;
      case 'rtc': offer(from, m.sdp); break;
      case 'ice': ice(from, m.c); break;
    }
  }

  // --- video to phones (WebRTC, host candidates only: LAN) ---
  function closePeer(id) {
    const p = rmt.peers.get(id);
    if (!p) return;
    rmt.peers.delete(id);
    p.pc.close();
  }
  function offer(id, sdp) {
    if (!rmt.viewers.has(id) || !sdp || typeof sdp.sdp !== 'string') return;
    closePeer(id);
    const pc = new RTCPeerConnection({ iceServers: [] });
    const peer = { pc, q: Promise.resolve(), answered: false, early: [] };
    rmt.peers.set(id, peer);
    pc.onicecandidate = e => {
      if (!e.candidate) return;
      if (peer.answered) send({ t: 'ice', to: id, c: e.candidate });
      else peer.early.push(e.candidate);
    };
    peer.q = peer.q.then(async () => {
      await pc.setRemoteDescription({ type: 'offer', sdp: sdp.sdp });
      const tr = pc.getTransceivers().find(t => t.receiver.track.kind === 'video');
      if (!tr) return;
      tr.direction = 'sendonly';
      const track = stream && stream.getVideoTracks()[0];
      if (track) { try { track.contentHint = 'motion'; } catch { /* optional */ } await tr.sender.replaceTrack(track); }
      await pc.setLocalDescription(await pc.createAnswer());
      send({ t: 'rtc', to: id, sdp: { type: 'answer', sdp: pc.localDescription.sdp } });
      peer.answered = true;
      for (const c of peer.early) send({ t: 'ice', to: id, c });
      peer.early = [];
      try {
        const p = tr.sender.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = 10e6;
        p.degradationPreference = 'maintain-framerate';
        await tr.sender.setParameters(p);
      } catch { /* optional */ }
    }).catch(() => {});
  }
  function ice(id, c) {
    const peer = rmt.peers.get(id);
    if (!peer || !c || typeof c.candidate !== 'string') return;
    peer.q = peer.q.then(() => peer.pc.addIceCandidate(c)).catch(() => {});
  }
  function syncTracks() {
    const track = (stream && stream.getVideoTracks()[0]) || null;
    for (const [id, { pc }] of rmt.peers) {
      const tr = pc.getTransceivers().find(t => t.receiver.track.kind === 'video');
      if (!tr || tr.direction !== 'sendonly') continue;
      // a track that wasn't in the original answer isn't signalled, so the viewer must renegotiate
      if (track && !tr.sender.track) send({ t: 'renego', to: id });
      else tr.sender.replaceTrack(track).catch(() => {});
    }
  }

  // --- connection to the local hub ---
  function reset() {
    for (const id of [...rmt.peers.keys()]) closePeer(id);
    for (const id of [...active.keys()]) if (typeof id === 'string') active.delete(id);
    rmt.viewers.clear();
    state.viewers = 0; state.remoteStatus = state.remoteOn ? 'starting…' : ''; changed();
  }
  function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${rmt.port}/?role=host&token=${rmt.token}`);
    rmt.ws = ws;
    ws.onopen = () => { state.remoteStatus = ''; changed(); };
    ws.onmessage = e => { try { onMessage(JSON.parse(e.data)); } catch { /* a bad message is ignored */ } };
    ws.onclose = () => {
      if (rmt.ws !== ws) return;
      rmt.ws = null;
      reset();
      if (state.remoteOn) rmt.retry = setTimeout(connect, 1000);
    };
  }
  async function applyRemote() {
    const mine = ++rmt.run;
    clearTimeout(rmt.retry);
    const old = rmt.ws;
    rmt.ws = null;
    if (old) old.close();
    state.urls = []; state.qr = '';
    reset();
    if (!state.remoteOn) return bridge.remoteStop();
    const r = await bridge.remoteStart({ port: state.remotePort }); // main holds the PIN's hash
    if (mine !== rmt.run || disposed) return;
    if (!r.ok) { state.remoteStatus = r.error; return changed(); }
    state.urls = r.urls || [];
    state.remoteSecure = !!r.secure;
    rmt.port = r.hostPort;
    state.qr = state.urls[0] ? await bridge.remoteQr(state.urls[0]) : '';
    if (mine !== rmt.run || disposed) return;
    rmt.token = r.token;
    connect();
    changed();
  }

  // ---------- the picture behind the drawing ----------
  function setVideo(next) {
    stream = next;
    video.srcObject = next;
    video.play().catch(() => {});
    syncTracks();
  }

  // ---------- MIDI ----------
  function midi(data, stamp) {
    const [status, note, velocity] = data;
    beamMidi?.(data, stamp, Object.values(state.midiMap).includes(note) && (status & 0xf0) === 0x90);
    if ((status & 0xf0) !== 0x90 || !velocity) return; // note-on only
    state.lastNote = note;
    if (state.learning) {
      const map = { ...state.midiMap };
      for (const k of Object.keys(map)) if (map[k] === note) map[k] = null;
      map[state.learning] = note;
      state.midiMap = map; state.learning = null;
      persist('midiMap', map);
      changed();
      return toast(`Bound ${noteName(note)}`);
    }
    changed();
    for (const [id] of ACTIONS) if (state.midiMap[id] === note) run(id);
  }
  function bindInputs() {
    if (!midiAccess) return;
    const inputs = [...midiAccess.inputs.values()];
    state.midiInputs = inputs.map(i => ({ id: i.id, name: i.name }));
    const want = inputs.some(i => i.id === state.midiIn) ? state.midiIn : 'all';
    for (const i of inputs) i.onmidimessage = want === 'all' || want === i.id ? e => midi(e.data, e.timeStamp) : null;
    state.midiStatus = inputs.length ? `${inputs.length} device${inputs.length > 1 ? 's' : ''}` : 'no devices';
    changed();
  }

  // ---------- settings ----------
  function set(key, value) {
    if (key === 'learning') { state.learning = value; return changed(); }
    if (key === 'shape') { state.shape = value; return changed(); }
    if (key === 'remotePin' && !/^\d{4,8}$/.test(value)) return changed();
    if (key === 'remotePort' && !(Number.isInteger(value) && value >= 1024 && value <= 65535)) return changed();
    if (key === 'webPens' && !value.length) return toast('Keep at least one pen on the web page');
    state[key] = value;
    if (key === 'remotePin') state.pinSet = true;
    persist(key, value);
    if (key === 'customColor' && state.pen !== CUSTOM) return setPen(CUSTOM);
    if (key === 'areaWidth' || key === 'areaSide') { layout(); send({ t: 'view', w: areaW, h: areaH }); send({ t: 'area', ...area() }); send({ t: 'bg', ...bg() }); sendSettings(); sendOutputs(); }
    else if (['remoteOn', 'remotePort', 'remotePin'].includes(key)) applyRemote();
    else if (key === 'notesSide') { send({ t: 'notesSide', side: value }); sendSettings(); }
    else if (key === 'webPens' || key === 'webTools') send({ t: 'web', ...web() });
    else if (key === 'midiIn') bindInputs();
    else if (key === 'notify' && !value) state.toast = '';
    changed();
  }

  const listeners = [
    // A button clicked with a pointer lets go of focus, so Enter and Space still cut and fade.
    // Keyboard presses (detail 0) keep focus where it is.
    [window, 'click', e => { if (e.detail) e.target.closest?.('[role=button]')?.blur(); }, true], // capture: a press stops the event
    [strip, 'pointerdown', down], [strip, 'pointermove', move], [strip, 'pointerup', up], [strip, 'pointercancel', up],
    [strip, 'contextmenu', e => e.preventDefault()],
    [window, 'keydown', e => {
      if (e.repeat && ['Enter', ' ', 'PageDown', 'PageUp', 'b', 'B'].includes(e.key)) return e.preventDefault(); // a held key must not cut again and again
      if (['SELECT', 'INPUT', 'TEXTAREA'].includes(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'f') document.fullscreenElement ? document.exitFullscreen() : screen.requestFullscreen().catch(() => {});
      else if (k === 'c') clearInk();
      // presentation clickers send Page Down, Page Up and B
      else if (k === 'pagedown' || k === 'pageup') { e.preventDefault(); run(k === 'pagedown' ? 'go' : 'back'); }
      else if (k === 'b') run('black');
      else if (k === 'l') run('spotlight');
      else if (k === 'h') setHidden(!state.hidden);
      else if (k === 'z') undo();
      else if (k === 'e') setPen(ERASER);
      else if (k === 'p') setPen(state.pen + 1);
      // 1–9 pick a scene, Shift with 1–9 picks a pen. e.code, so Shift does not change the key.
      else if (/^Digit[1-9]$/.test(e.code)) e.shiftKey ? setPen(+e.code.slice(5) - 1) : run('scene' + e.code.slice(5));
      else if ((k === 'enter' || k === ' ') && !e.target.closest?.('[role=button]')) { e.preventDefault(); run(k === ' ' ? 'fade' : 'cut'); }
    }],
  ];
  for (const [t, type, fn, capture] of listeners) t.addEventListener(type, fn, capture);

  if (!state.pinSet) { state.remotePin = newPin(); state.pinSet = true; persist('remotePin', state.remotePin); }
  bridge.onCert(() => { if (state.remoteOn) applyRemote(); });
  layout();
  send({ t: 'bg', ...bg() });
  sendOutputs();
  applyRemote();
  navigator.requestMIDIAccess?.().then(a => { midiAccess = a; a.onstatechange = bindInputs; bindInputs(); })
    .catch(() => { state.midiStatus = 'permission denied'; changed(); });
  changed();

  return {
    set, run, midi, video: setVideo, onMidi: fn => { beamMidi = fn; }, lock: on => { locked = on; }, newPin: () => set('remotePin', newPin()),
    dispose() {
      disposed = true;
      resized.disconnect();
      for (const [t, type, fn, capture] of listeners) t.removeEventListener(type, fn, capture);
      clearTimeout(rmt.retry);
      const ws = rmt.ws; rmt.ws = null; ws?.close();
    },
  };
}
