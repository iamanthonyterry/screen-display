// The Beam show from the operator's side: tempo, MIDI clock, phone health and the show check.
// The arithmetic and messages are those of the 1.x dashboard (beam/public/console.js).
const { sourcesIn } = require('./switcher');

const clamp = (v, low, high, fallback) => { const n = Number(v); return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : fallback; };

const beatList = (bpm, seconds) => {
  const step = 60000 / clamp(bpm, 40, 220, 120), beats = [];
  for (let t = 0; t <= clamp(seconds, 3, 600, 30) * 1000; t += step) beats.push(Math.round(t));
  return beats;
};
const parseBeats = text => String(text).split(/[\s,]+/).filter(Boolean).map(Number).filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
const listBeatMs = beats => {
  if (beats.length < 2) return 0;
  const gaps = beats.slice(1).map((b, i) => b - beats[i]).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] || 0;
};

const LEAD_MS = 200, HORIZON_MS = 2500, REFRESH_MS = 450;

// Tempo and MIDI clock. request(route, body) reaches the Beam server; onChange redraws the panel.
function createBeat({ request, onChange, now = () => performance.now(), wall = () => Date.now() }) {
  const s = {
    bpm: 120, length: 30, lead: 3, flashLength: 0.25, onMs: 120, flashes: 1, custom: null,
    follow: false, notes: false, running: false, clockBpm: 0, status: 'idle',
  };
  let showOn = false, beatMs = 500, tick = -1, intervals = [], lastTick = 0, started = 0, anchorBeat = 0, anchor = 0, lastBlock = 0, timer = null, taps = [];
  const say = status => { s.status = status; onChange(); };

  const currentBeatMs = () => s.follow && s.clockBpm ? beatMs : 60000 / s.bpm;
  const flash = (ms = currentBeatMs()) => {
    const beat = Math.max(120, Math.min(4000, Math.round(ms)));
    const onMs = s.flashLength === 'fixed' ? clamp(s.onMs, 30, 2500, 120) : Math.max(30, Math.min(2500, Math.round(beat * s.flashLength)));
    return { onMs, flashes: s.flashes, beatMs: beat };
  };
  const beats = () => s.custom === null ? beatList(s.bpm, s.length) : parseBeats(s.custom);

  function track({ startAt, lastBeat, onMs, endOffset }) {
    clearInterval(timer);
    const end = startAt + (Number.isFinite(Number(endOffset)) ? Number(endOffset) : lastBeat + onMs);
    timer = setInterval(() => {
      const t = wall();
      if (t < startAt) say(`starts in ${((startAt - t) / 1000).toFixed(1)} s`);
      else if (t < end) say(`running ${((t - startAt) / 1000).toFixed(1)} of ${((end - startAt) / 1000).toFixed(1)} s`);
      else { clearInterval(timer); say('finished'); }
    }, 200);
  }
  async function send(route, body) {
    const r = await request(route, body);
    if (!r.ok) return say(r.error || 'failed');
    track(r);
  }
  function halt(status = 'stopped') {
    clearInterval(timer);
    showOn = false;
    say(status);
  }

  // A window of beats ahead of now, placed on the clock's own grid.
  function pump(force) {
    if (!s.follow || !s.running || !showOn) return;
    const t = now(), seen = Math.max(lastTick, started);
    if (!force && t - lastBlock < REFRESH_MS) return;
    if (!seen || t - seen > 1200) return;
    const beat = Math.max(120, Math.min(4000, s.clockBpm ? beatMs : 60000 / s.bpm));
    const startAt = Math.round(wall() + LEAD_MS);
    const zero = wall() + (anchor - t) - anchorBeat * beat; // server time of MIDI beat 0
    const first = Math.max(0, Math.ceil((startAt - zero) / beat)), list = [];
    for (let n = first; list.length < 64; n++) {
      const offset = zero + n * beat - startAt;
      if (offset > HORIZON_MS) break;
      if (offset >= 0) list.push(Math.round(offset));
    }
    if (!list.length) return;
    lastBlock = t;
    const f = flash(beat);
    request('clock', { startAt, beats: list, beatOffset: first, ...f });
  }

  function measure(t) {
    const gap = lastTick ? t - lastTick : 0;
    if (gap >= 2 && gap <= 120) {
      intervals.push(gap);
      if (intervals.length > 24) intervals.shift();
      const median = [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length / 2)];
      const bpm = 60000 / (median * 24);
      if (bpm >= 20 && bpm <= 400) { s.clockBpm = bpm; beatMs = median * 24; }
    } else if (gap > 120) { // a break is not a tempo sample; move the grid past it
      if (s.running && anchor) anchor += gap;
      intervals = [];
    }
    lastTick = t;
    if (s.running && ++tick >= 0 && tick % 24 === 0) {
      anchorBeat = tick / 24;
      anchor = t;
      onChange(); // once a beat is often enough to show the tempo
    }
  }
  function place(ticks, t) {
    anchorBeat = Math.floor(ticks / 24);
    anchor = t - (ticks % 24) * ((s.clockBpm ? beatMs : 60000 / s.bpm) / 24);
    tick = ticks - 1;
  }

  // bound: the note already runs a Canvas action, so it does not also flash the phones.
  function midi(data, stamp, bound) {
    const real = now(), t = Number.isFinite(stamp) && Math.abs(stamp - real) < 1000 ? stamp : real;
    const byte = data[0];
    if (byte === 0xf8) return measure(t);
    if (byte === 0xfa || byte === 0xfb) {
      if (byte === 0xfa) { tick = -1; anchorBeat = 0; anchor = t; } else place(Math.max(0, tick + 1), t);
      s.running = true; showOn = s.follow; started = t; lastTick = 0;
      if (s.follow) { lastBlock = 0; pump(true); say('following MIDI clock'); } else onChange();
    } else if (byte === 0xfc) {
      s.running = false; lastTick = 0;
      if (showOn) { request('stop', {}); halt('MIDI transport stopped'); } else onChange();
    } else if (byte === 0xf2 && data.length >= 3) { // song position, in 16th notes
      place((((data[2] & 0x7f) << 7) | (data[1] & 0x7f)) * 6, t);
    } else if ((byte & 0xf0) === 0x90 && data[2] > 0 && s.notes && !bound) {
      request('flash', { onMs: Math.max(80, flash().onMs), leadMs: 60 });
    }
  }

  const pumping = setInterval(() => pump(false), 150);
  return {
    state: s, beats, flash, midi,
    set(changes) { Object.assign(s, changes); onChange(); },
    setBpm(v) { s.bpm = Math.round(clamp(v, 40, 220, 120)); s.custom = null; onChange(); },
    setFollow(on) {
      if (on === s.follow) return;
      s.follow = on;
      if (!on) { if (showOn) request('stop', {}); halt(); return; }
      showOn = s.running; lastBlock = 0; pump(true); say('MIDI clock follow');
    },
    start() {
      const list = beats();
      if (!list.length) return say('no beats');
      return send('start', { beats: list, ...flash((s.custom !== null && listBeatMs(list)) || undefined), leadMs: clamp(s.lead, 1, 15, 3) * 1000 });
    },
    calibrate: () => send('calibrate', { interval: 1000, count: 20, leadMs: clamp(s.lead, 1, 15, 3) * 1000 }),
    stop() { request('stop', {}); halt(); },
    // Tap along to the song. A pause of more than 2.5 s starts a new count.
    tap() {
      const t = now();
      if (taps.length && t - taps[taps.length - 1] > 2500) taps = [];
      taps.push(t);
      if (taps.length > 6) taps.shift();
      if (taps.length < 2) return say('tap again');
      this.setBpm(60000 / ((taps[taps.length - 1] - taps[0]) / (taps.length - 1)));
    },
    halt,
    dispose() { clearInterval(timer); clearInterval(pumping); },
  };
}

const phoneName = m => m.name || `${m.platform || 'Phone'} ${String(m.id).replace(/-/g, '').slice(-4).toUpperCase()}`;

// The phones that need attention, since the operator cannot walk around during a show.
function health(devices, { mode, lightMode }, wall = Date.now()) {
  const groups = [['offline'], ['locked or in another app'], ['not reporting'], ['not clock synced'], ['with a clock error over 40 ms'], ['using screen light']];
  for (const m of devices) {
    const add = i => groups[i].push(phoneName(m));
    if (!m.online) { add(0); continue; }
    if (m.caps?.hidden) add(1); else if (m.seen && wall - m.seen > 40000) add(2);
    if (m.caps?.synced === false) add(3); else if (m.caps?.synced && (m.caps.rtt || 0) / 2 > 40) add(4);
    if (mode === 'show' && lightMode !== 'screen' && ['fallback', 'none'].includes(m.caps?.torch)) add(5);
  }
  return groups.filter(g => g.length > 1).map(([what, ...names]) =>
    `${names.length} ${what}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3} more` : ''}`);
}

// Everything to look at before the show: [title, passed, what was found or what to do].
function showCheck({ beam, out, show, network }) {
  const online = beam.devices.filter(m => m.online);
  const lightMode = beam.info?.settings?.lightMode;
  const none = 'No phone is connected. Scan the join code with a phone and keep the page open.';
  const rows = [];
  const add = (title, ok, text) => rows.push([title, !!ok, text]);

  const ip = beam.info?.lanIp;
  add('Wi‑Fi', beam.running && ip && !['127.0.0.1', '::1'].includes(ip),
    !beam.running ? 'Beam is off.' : ip && !['127.0.0.1', '::1'].includes(ip) ? `Phones reach this computer at ${ip}.` : 'This computer has no Wi‑Fi address. Join the same network as the phones.');
  if (network && network.applicable !== false) add('Local Network permission', network.granted,
    network.granted ? 'macOS allows it.' : 'Open System Settings > Privacy & Security > Local Network, turn on Screen Display, then reopen it.');

  const torch = online.filter(m => !m.caps?.hidden && m.caps?.torch === 'yes').length;
  add('Phone camera light', lightMode !== 'screen' && torch,
    !online.length ? none : lightMode === 'screen' ? 'Phones are set to Screen only. Choose Auto to use the camera light.'
      : torch ? `${torch} of ${online.length} report a working camera light.` : 'No phone reports a working camera light.');

  const bad = online.filter(m => !m.caps?.synced || (m.caps.rtt || 0) / 2 > 40);
  add('Clock sync', online.length && !bad.length,
    !online.length ? none : bad.length ? `Move closer to the router: ${bad.slice(0, 3).map(phoneName).join(', ')}.` : `All ${online.length} are synced.`);

  const live = online.filter(m => out?.phones?.[m.id]?.live).length;
  add('Video', beam.video && live, !beam.video ? 'Phones are in Light only mode. Skip this for a light-only show.'
    : live ? `${live} of ${online.length} send video.` : 'No video has arrived. Keep phones awake and check Local Network.');

  const outputs = [out?.display && 'screen', out?.ndi && 'NDI', out?.syphon && 'Syphon'].filter(Boolean);
  // what was asked for is not what runs: an error, or NDI that never started, fails
  const broken = out?.errors?.[0] || (out?.ndi && !out.ndiStatus && 'NDI has not started.');
  const dark = sourcesIn(show.program, show.scenes || []).filter(id => id.startsWith('phone:') && !out?.phones?.[id.slice(6)]?.live);
  add('Output', outputs.length && !broken && !dark.length, broken || (!outputs.length ? 'No output is on. Turn one on under Outputs.'
    : dark.length ? 'A phone on Program is sending no picture.' : `${outputs.join(', ')} on.`));
  add('Join code', beam.qr?.mode !== 'off', beam.qr?.mode === 'off' ? 'The join code is not on the picture.' : `Shown ${beam.qr.mode === 'full' ? 'full screen' : 'in a corner'}.`);
  return rows;
}

module.exports = { beatList, parseBeats, listBeatMs, createBeat, health, showCheck, phoneName };
