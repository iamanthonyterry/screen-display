// Phone page.
// 1. Opens the rear camera and keeps the screen awake.
// 2. Sends one video stream to the laptop.
// 3. Syncs its clock to the laptop, then blinks on the beat times the laptop sends.

const id = sessionStorage.getItem('beam-id') || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()));
sessionStorage.setItem('beam-id', id);

const ui = {
  recover: document.getElementById('recover'),
  selfview: document.getElementById('selfview'),
  flash: document.getElementById('flash'),
  splash: document.querySelector('.splash'),
  teamView: document.getElementById('team-view'),
  teamBadge: document.getElementById('team-badge'),
  teamName: document.getElementById('team-name'),
  teamNote: document.getElementById('team-note'),
  teamPlayer: document.getElementById('team-player'),
  quizView: document.getElementById('quiz-view'),
  quizPlayer: document.getElementById('quiz-player'),
  quizProgress: document.getElementById('quiz-progress'),
  quizQuestion: document.getElementById('quiz-question'),
  quizOptions: document.getElementById('quiz-options'),
  quizResult: document.getElementById('quiz-result'),
  quizScore: document.getElementById('quiz-score'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stream = null;
let track = null;
let pc = null;
let sender = null;
let appliedQuality = ''; // the preset the open camera already uses
let offerSeq = 0; // numbers this page's offers, so late answers can be dropped
let offering = false; // is an offer already on its way to the laptop?
let retries = 0; // offers sent since the link last worked
let retryTimer = 0;
let offerAgain = false; // was another offer asked for while that one ran?
let wakeLock = null;
let started = false;
let beginning = false; // is the camera opening right now?
let torchWorked = null; // null = not tried yet
let forceScreen = false; // the host asked every phone to use the screen
let speak = null;

// What the host asked for. Light only is the default: the camera opens for the
// light, but no video goes to the laptop, so the Wi-Fi stays free for many phones.
const conf = {
  lightMode: 'auto', video: 'off', color: 'white', quality: 'low', qualities: null,
  facing: 'environment', mode: 'show', team: null, quiz: null, name: '',
};

// Screen light colours. The camera light is always white.
const COLORS = { white: '#ffffff', warm: '#ffd9a0', red: '#ff2d2d', blue: '#2d7bff' };

function applyColor() {
  document.documentElement.style.setProperty('--flash', COLORS[conf.color] || COLORS.white);
}
const needCamera = () => conf.mode === 'show' && (conf.video === 'on' || conf.lightMode !== 'screen');

// ---------- clock ----------

// offset: add this to performance.now() to get the laptop's clock.
const clock = { offset: 0, rtt: 0, synced: false };

const serverToPerf = (serverMs) => serverMs - clock.offset;

async function syncClock(samples = 5) {
  let best = null;
  for (let i = 0; i < samples; i += 1) {
    const t0 = performance.now();
    try {
      const res = await fetch('/api/time', { cache: 'no-store' });
      const data = await res.json();
      const t1 = performance.now();
      const rtt = t1 - t0;
      const offset = data.t + rtt / 2 - t1;
      if (!best || rtt < best.rtt) best = { rtt, offset };
    } catch {
      /* keep the old value */
    }
    if (i < samples - 1) await sleep(60);
  }
  if (best) {
    clock.offset = best.offset;
    clock.rtt = Math.round(best.rtt);
    clock.synced = true;
  }
  return clock.synced;
}

// ---------- camera light ----------

async function tryTorch(on) {
  if (!track) return false;
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    return true;
  } catch {
    return false;
  }
}

// Try the camera light once and keep the answer for the whole show.
async function testTorch() {
  const worked = await tryTorch(true);
  await sleep(250);
  await tryTorch(false);
  torchWorked = worked;
}

// iPhone does not report this correctly, so "unknown" is a real answer.
function torchCapability() {
  try {
    const caps = track?.getCapabilities?.();
    if (caps && 'torch' in caps) return caps.torch ? 'yes' : 'no';
  } catch {
    /* not supported here */
  }
  return 'unknown';
}

// The host can hold the light on; a beat show takes over while it runs.
let held = false;

// A new or reconfigured camera track starts dark, whatever the pump last set.
function relight() {
  if (!track) return;
  appliedLight = null;
  setDesiredLight(wantLight);
}

// ---------- the light pump ----------
// One place turns the light on and off, in order. If the beats come faster than
// the phone can switch the camera light, the pump skips to the newest state.

let wantLight = false;
let appliedLight = false;
let pumping = false;

function setDesiredLight(on) {
  wantLight = on;
  if (!pumping) pump();
}

async function pump() {
  pumping = true;
  while (appliedLight !== wantLight) {
    appliedLight = wantLight;
    const ok = await applyLight(appliedLight);
    if (!ok) {
      torchWorked = false;
      await applyLight(appliedLight);
      report();
    }
  }
  pumping = false;
}

async function applyLight(on) {
  if (torchWorked && !forceScreen) {
    const ok = await tryTorch(on);
    if (ok) return true;
    return false;
  }
  ui.flash.classList.toggle('on', on);
  return true;
}

// ---------- the show ----------

// A show is a list of light pulses in laptop time. A beat can have more than
// one flash: the beat is split into equal parts. The pulse keeps its beat
// number, so patterns still change on beats, not on each flash.
const show = { running: false, pulses: [], index: 0, endAt: 0, raf: 0, pattern: 'all', phone: 0 };
let extraFlashes = []; // one-off flashes from the laptop (MIDI notes)

// The pattern decides if this phone blinks on a given beat. The number is the
// phone's group if the host set one, otherwise its join order. A pattern makes
// groups take turns; it cannot move light across the room by itself.
function patternOn(beat) {
  const n = show.phone;
  switch (show.pattern) {
    case 'alternate':
      return (beat + n) % 2 === 0;
    case 'rolling':
      return (beat + n) % 4 < 2;
    case 'random': {
      // A small hash, so each phone gets its own scatter of beats.
      let h = (beat * 374761393 + n * 668265263) | 0;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      return ((h ^ (h >>> 16)) >>> 0) % 100 < 50;
    }
    default:
      return true;
  }
}

function pulsesFrom(msg) {
  const start = Number(msg.startAt);
  if (!Number.isFinite(start) || !Array.isArray(msg.beats)) return [];
  const count = Math.max(1, Math.min(4, Math.round(Number(msg.flashes) || 1)));
  const beat = Math.max(120, Math.min(4000, Number(msg.beatMs) || 500));
  const step = beat / count;
  const onMs = Math.max(10, Math.min(2500, Number(msg.onMs) || 120));
  const base = Math.max(0, Math.trunc(Number(msg.beatOffset) || 0));
  const pulses = [];
  msg.beats.forEach((value, i) => {
    const offset = Number(value);
    if (!Number.isFinite(offset)) return;
    const beatStart = start + offset;
    for (let k = 0; k < count; k += 1) {
      const s = beatStart + k * step;
      pulses.push({ start: s, end: s + onMs, beat: base + i });
    }
  });
  return pulses.sort((a, b) => a.start - b.start);
}

function ensureTick() {
  if (!show.raf) show.raf = requestAnimationFrame(tickShow);
}

// Counts schedules and stops, so one still waiting on the clock can tell it is out of date.
let asked = 0;

function startShow(msg) {
  if (!started) return;
  const pulses = pulsesFrom(msg);
  if (!pulses.length) return;
  const nowServer = performance.now() + clock.offset;

  show.pulses = pulses;
  show.pattern = msg.pattern || 'all';
  show.phone = Number(msg.index) || 0;
  show.index = 0;
  show.endAt = pulses[pulses.length - 1].end + 500;
  // Late join: skip the flashes that have already ended.
  while (show.index < pulses.length && nowServer >= pulses[show.index].end) show.index += 1;

  show.running = true;
  setDesiredLight(false);
  ensureTick();
}

// MIDI clock follow sends short windows of future beats. A window replaces
// every future beat it covers, so a tempo change takes effect cleanly. Beats
// that already started keep their remaining flashes, and are never added a
// second time; that stops a tempo change from making a double flash.
function applyClock(msg) {
  if (!started) return;
  const pulses = pulsesFrom(msg);
  if (!pulses.length) return;
  if (!show.running) {
    startShow(msg);
    return;
  }
  const nowServer = performance.now() + clock.offset;
  const firstBeat = Number.isFinite(Number(msg.beatOffset))
    ? Math.max(0, Math.trunc(Number(msg.beatOffset)))
    : pulses[0].beat;
  const lastBeat = firstBeat + (Array.isArray(msg.beats) ? msg.beats.length : 1) - 1;

  const startedBeats = new Set();
  for (const p of show.pulses) if (p.start <= nowServer) startedBeats.add(p.beat);
  const kept = show.pulses.filter((p) => {
    if (p.end <= nowServer) return false; // finished
    if (startedBeats.has(p.beat)) return true; // finish the beat that is on now
    return p.beat < firstBeat || p.beat > lastBeat; // outside this window
  });
  const added = pulses.filter((p) => !startedBeats.has(p.beat) && p.end > nowServer);

  show.pulses = kept.concat(added).sort((a, b) => a.start - b.start);
  show.index = 0;
  while (show.index < show.pulses.length && nowServer >= show.pulses[show.index].end) show.index += 1;
  show.endAt = show.pulses.length ? show.pulses[show.pulses.length - 1].end + 500 : nowServer;
  if (msg.pattern) show.pattern = msg.pattern;
  if (Number.isFinite(Number(msg.index))) show.phone = Number(msg.index);
  show.running = true;
  ensureTick();
}

// One flash from a MIDI note. It works with or without a beat show.
function flashNow({ at, onMs = 120 }) {
  if (!started) return;
  const start = Number(at);
  if (!Number.isFinite(start)) return;
  const ms = Math.max(10, Math.min(2500, Number(onMs) || 120));
  const nowServer = performance.now() + clock.offset;
  if (start + ms <= nowServer) return;
  extraFlashes.push({ start, end: start + ms });
  extraFlashes = extraFlashes.filter((f) => f.end > nowServer).sort((a, b) => a.start - b.start);
  ensureTick();
}

function stopShow() {
  asked += 1;
  show.running = false;
  extraFlashes = [];
  if (show.raf) cancelAnimationFrame(show.raf);
  show.raf = 0;
  setDesiredLight(held);
}

function tickShow() {
  show.raf = 0;
  if (!started) return;
  const nowServer = performance.now() + clock.offset;

  if (!show.running && extraFlashes.length === 0) {
    setDesiredLight(held);
    return;
  }

  if (show.running) {
    while (show.index < show.pulses.length && nowServer >= show.pulses[show.index].end) show.index += 1;
  }

  let on = false;
  if (show.running) {
    for (let i = show.index; i < show.pulses.length; i += 1) {
      const p = show.pulses[i];
      if (p.start > nowServer) break;
      if (nowServer < p.end && patternOn(p.beat)) {
        on = true;
        break;
      }
    }
  }
  if (!on) {
    for (const f of extraFlashes) {
      if (f.start > nowServer) break;
      if (nowServer < f.end) {
        on = true;
        break;
      }
    }
  }
  setDesiredLight(on);

  if (extraFlashes.length && extraFlashes[0].end <= nowServer) {
    extraFlashes = extraFlashes.filter((f) => f.end > nowServer);
  }

  if (show.running && nowServer > show.endAt) show.running = false;
  if (show.running || extraFlashes.length) {
    show.raf = requestAnimationFrame(tickShow);
  } else {
    setDesiredLight(held);
  }
}

// ---------- screen awake ----------

async function keepAwake() {
  if (!('wakeLock' in navigator)) return false;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      if (started && document.visibilityState === 'visible') keepAwake();
    });
    return true;
  } catch {
    return false;
  }
}

document.addEventListener('visibilitychange', () => {
  if (started && document.visibilityState === 'visible') {
    keepAwake();
    // A hidden page stops animation frames. Start the beat loop again when the
    // page comes back. Beats that passed while it was hidden are skipped.
    if ((show.running || extraFlashes.length) && !show.raf) show.raf = requestAnimationFrame(tickShow);
    if (!speak || speak.readyState === EventSource.CLOSED) listen();
  }
  // Tell the laptop when the phone is locked or in another app, so the host
  // can see that this phone may miss beats.
  if (started) report();
});

// ---------- video ----------

// The size the laptop chose. The numbers come from the laptop in /api/info, so
// this page does not keep a second copy of the table.
function preset() {
  return conf.qualities?.[conf.quality] || { width: 640, height: 480, fps: 15, bitrate: 1_200_000 };
}

async function openCamera() {
  const p = preset();
  const constraints = {
    audio: false,
    video: {
      facingMode: { ideal: conf.facing },
      width: { ideal: p.width },
      height: { ideal: p.height },
      frameRate: { ideal: p.fps, max: p.fps + 5 },
    },
  };
  stream = await navigator.mediaDevices.getUserMedia(constraints);
  track = stream.getVideoTracks()[0];
  // The camera opened with this preset already, and the link starts fresh.
  appliedQuality = conf.quality;
  retries = 0;
  ui.selfview.srcObject = stream;
  ui.selfview.play().catch(() => {});
  return stream;
}

// Set the sender's bitrate cap and ask it to keep the chosen picture size. If
// the network is slow, the phone sends fewer frames, not a smaller picture:
// Chromium starts a link with a low bandwidth estimate, and
// "maintain-framerate" makes it begin at 320x240 for Low. A browser that
// rejects the size setting still gets the bitrate cap.
async function tuneSender(p) {
  if (!sender) return;
  const apply = async (keepSize) => {
    const params = sender.getParameters();
    if (keepSize) params.degradationPreference = 'maintain-resolution';
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = p.bitrate;
    await sender.setParameters(params);
  };
  try {
    await apply(true);
  } catch {
    try {
      await apply(false);
    } catch {
      /* video still works without these limits */
    }
  }
}

function waitForIce(peer) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (peer.iceGatheringState === 'complete') {
        peer.removeEventListener('icegatheringstatechange', done);
        resolve();
      }
    };
    peer.addEventListener('icegatheringstatechange', done);
    setTimeout(resolve, 4000);
  });
}

async function sendOffer() {
  if (conf.video !== 'on' || !track || !stream) return;
  // One offer at a time. Two in flight make the laptop answer twice, and the
  // extra answer lands on a link that is already settled. A request that comes
  // during the wait runs straight after, so no ask is ever lost.
  if (offering) {
    offerAgain = true;
    return;
  }
  offering = true;
  try {
    await makeOffer();
  } finally {
    offering = false;
    if (offerAgain) {
      offerAgain = false;
      sendOffer();
    }
  }
}

async function makeOffer() {
  pc?.close();
  pc = new RTCPeerConnection({ iceServers: [] });
  pc.beamOffer = String(++offerSeq);

  sender = pc.addTrack(track, stream);
  await tuneSender(preset());

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      retries = 0;
      clearTimeout(retryTimer);
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIce(pc);

  await fetch('/api/signal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, kind: 'offer', sdp: pc.localDescription, offerId: pc.beamOffer }),
  });

  // The laptop may answer late, or lose the first offer while its page loads.
  // If the link is not up shortly after an offer, send one more. After three,
  // stop: the laptop will ask again when it is ready.
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (conf.video !== 'on' || !pc || pc.connectionState === 'connected' || retries >= 3) return;
    retries += 1;
    sendOffer();
  }, 8000);
}

// A new preset from the laptop. The camera and the link change at once, so the
// host sees the new size without a reconnect.
async function applyQuality() {
  // Light only: the camera runs for the torch and must keep its format.
  if (conf.video !== 'on') return;
  // A camera that already has this size must not be asked again: some phones
  // pick a smaller format the second time.
  if (appliedQuality === conf.quality) return;
  const p = preset();
  appliedQuality = conf.quality;
  if (track) {
    try {
      await track.applyConstraints({
        width: { ideal: p.width },
        height: { ideal: p.height },
        frameRate: { ideal: p.fps, max: p.fps + 5 },
      });
    } catch {
      /* some phones keep the old size; the link still works */
    }
  }
  if (sender && pc) await tuneSender(p);
}

// Front or back camera, for the feed on the laptop. Video only: the front camera
// usually has no light, so a flip must never break a light-only show.
async function flipCamera() {
  if (conf.video !== 'on' || conf.lightMode === 'screen' || !stream) return;
  conf.facing = conf.facing === 'environment' ? 'user' : 'environment';
  try { pc?.close(); } catch { /* already closed */ }
  pc = null;
  sender = null;
  track?.stop();
  stream = null;
  track = null;
  try {
    await openCamera();
    relight();
    await sendOffer();
    report();
  } catch {
    /* the old camera is gone; the host can flip again */
  }
}

// ---------- messages from the laptop ----------

function listen() {
  try { speak?.close(); } catch { /* already closed */ }
  speak = new EventSource('/api/events?id=' + encodeURIComponent(id));

  // Runs on the first connect and on every reconnect. A reconnect means the
  // laptop lost our video too, so send a fresh offer each time.
  speak.onopen = () => {
    if (!started) return;
    if (conf.video === 'on' && track) sendOffer();
  };

  speak.addEventListener('hello', (event) => {
    const { name } = JSON.parse(event.data);
    if (name) {
      conf.name = name;
      renderName();
    }
  });

  speak.addEventListener('answer', async (event) => {
    const { sdp, offerId } = JSON.parse(event.data);
    // Take one answer, for the newest offer. A second answer - from a second
    // dashboard, or for an offer this page already replaced - would land on a
    // link that is settled, and the browser would reject it.
    if (!pc || pc.beamAnswered || pc.signalingState !== 'have-local-offer') return;
    if (offerId && offerId !== pc.beamOffer) return;
    pc.beamAnswered = true;
    try {
      await pc.setRemoteDescription(sdp);
    } catch {
      /* the next offer will try again */
    }
  });

  speak.addEventListener('command', async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.action === 'schedule') {
      // Fresh clock sync first, so the beats line up. The lead-in covers this time.
      const mine = ++asked;
      await syncClock(4);
      if (mine !== asked) return;
      startShow(msg);
      report();
    }
    if (msg.action === 'clock') {
      // MIDI clock follow: the phone already synced its clock. Do not pause for
      // another sync, so this window of beats starts on time.
      applyClock(msg);
    }
    if (msg.action === 'flashNow') flashNow(msg);
    if (msg.action === 'lightMode') {
      conf.lightMode = msg.mode === 'screen' ? 'screen' : 'auto';
      await applySettings();
    }
    if (msg.action === 'mode') {
      const next = ['show', 'teams', 'quiz'].includes(msg.mode) ? msg.mode : 'show';
      if (next !== conf.mode) {
        conf.mode = next;
        if (next === 'quiz') quizLocalAnswer = null;
        applyModeView();
        await applySettings();
        report();
      }
    }
    if (msg.action === 'name') {
      conf.name = msg.name || '';
      renderName();
    }
    if (msg.action === 'team') {
      conf.team = msg.team || null;
      if (conf.mode === 'teams') renderTeam();
    }
    if (msg.action === 'quiz') {
      conf.quiz = msg.quiz || null;
      if (conf.mode === 'quiz') renderQuiz();
    }
    if (msg.action === 'pattern') {
      show.pattern = msg.pattern || 'all';
      // The laptop sends the number to use: the phone's group, or its join order.
      if (Number.isFinite(msg.index)) show.phone = msg.index;
    }
    if (msg.action === 'color') {
      conf.color = msg.color || 'white';
      applyColor();
    }
    if (msg.action === 'video') {
      conf.video = msg.on ? 'on' : 'off';
      await applySettings();
    }
    if (msg.action === 'quality') {
      conf.quality = msg.quality || 'low';
      await applyQuality();
      // Changing the camera's size can put its light out.
      relight();
    }
    if (msg.action === 'flip') await flipCamera();
    if (msg.action === 'light') {
      held = msg.on === true;
      if (!show.running && !extraFlashes.length) setDesiredLight(held);
    }
    if (msg.action === 'stopBeats') stopShow();
    if (msg.action === 'blinkLight') await blinkLight();
    if (msg.action === 'blinkScreen') await blinkScreen();
    if (msg.action === 'reoffer' && started) await sendOffer();
    if (msg.action === 'reset') await sendOffer();
  });
}

async function report() {
  try {
    await fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        caps: {
          video: conf.video,
          torch: !track ? 'none' : torchWorked === false ? 'fallback' : torchWorked === true ? 'yes' : torchCapability(),
          wakeLock: wakeLock ? 'yes' : 'no',
          rtt: clock.rtt,
          synced: clock.synced,
          hidden: document.visibilityState === 'hidden',
          mode: conf.mode,
          ua: navigator.userAgent,
          at: Date.now(),
        },
      }),
    });
  } catch {
    /* the laptop is gone; nothing to show */
  }
}

// ---------- one-off tests ----------

async function blinkLight(times = 3, onMs = 380, offMs = 260) {
  if (forceScreen) {
    await blinkScreen(times);
    return true;
  }
  const ok = await tryTorch(true);
  if (!ok) {
    torchWorked = false;
    await blinkScreen(times);
    report();
    return false;
  }
  for (let i = 0; i < times; i += 1) {
    await tryTorch(true);
    await sleep(onMs);
    await tryTorch(false);
    await sleep(offMs);
  }
  torchWorked = true;
  return true;
}

async function blinkScreen(times = 3, onMs = 300, offMs = 240) {
  for (let i = 0; i < times; i += 1) {
    ui.flash.classList.add('on');
    await sleep(onMs);
    ui.flash.classList.remove('on');
    await sleep(offMs);
  }
}

// ---------- modes: teams and quiz ----------

const QUIZ_LETTERS = ['A', 'B', 'C', 'D'];
// Screen Display's game quiz: the same shapes and order as its screen.
const QUIZ_SHAPES = ['★', '●', '■', '♥\uFE0E'];
let quizClock = 0;
let quizLocalAnswer = null; // { questionId, option } until the laptop confirms

function renderName() {
  const text = conf.name ? `You are ${conf.name}` : '';
  for (const el of [ui.teamPlayer, ui.quizPlayer]) {
    if (!el) continue;
    el.textContent = text;
    el.hidden = !text;
  }
}

function applyModeView() {
  const mode = conf.mode;
  renderName();
  if (ui.splash) ui.splash.hidden = mode !== 'show';
  if (ui.teamView) ui.teamView.hidden = mode !== 'teams';
  if (ui.quizView) ui.quizView.hidden = mode !== 'quiz';
  if (mode !== 'show') {
    stopShow();
    setDesiredLight(false);
    if (track) tryTorch(false).catch(() => {});
  }
  if (mode === 'teams') renderTeam();
  if (mode === 'quiz') renderQuiz();
}

function renderTeam() {
  if (!ui.teamView) return;
  const team = conf.team;
  if (!team) {
    ui.teamBadge.textContent = '?';
    ui.teamBadge.style.background = '';
    ui.teamName.textContent = 'Waiting for teams';
    ui.teamNote.textContent = 'The host will pick teams soon.';
    return;
  }
  ui.teamBadge.textContent = String(team.number);
  ui.teamBadge.style.background = team.color || '#5aa9ff';
  ui.teamName.textContent = team.name;
  ui.teamNote.textContent = `Team ${team.number} of ${team.total}`;
}

// In Screen Display's team order, the same colors as its screen.
const QUIZ_TEAM_COLORS = ['#be2828', '#1e5fc8', '#237d32', '#8c6900', '#5f646e'];

function renderQuiz() {
  if (!ui.quizView) return;
  renderName();
  const q = conf.quiz;
  clearInterval(quizClock);
  ui.quizView.classList.toggle('game', q?.style === 'game');
  ui.quizScore.style.cssText = q?.team ? `background:${QUIZ_TEAM_COLORS[q.team.index]};color:#fff;padding:4px 12px;border-radius:99px` : '';
  if (q?.style === 'game' && q.phase === 'lobby') return renderLobby(q);
  ui.quizOptions.replaceChildren();
  ui.quizResult.textContent = '';
  ui.quizScore.textContent = '';
  if (!q || !q.active || q.phase === 'idle') {
    ui.quizProgress.textContent = '';
    ui.quizQuestion.textContent = 'Waiting for the quiz to start.';
    if (q && q.yourScore) ui.quizScore.textContent = `Your score: ${q.yourScore}`;
    return;
  }

  if (q.phase === 'scores') {
    ui.quizProgress.textContent = 'Scoreboard';
    ui.quizQuestion.textContent = q.style !== 'game' || q.final ? 'Final scores' : q.team ? 'Top teams' : 'Top players';
    const list = document.createElement('ol');
    list.className = 'quiz-score-list';
    for (const row of q.scores || []) {
      const li = document.createElement('li');
      if (row.mine) li.className = 'mine';
      const name = document.createElement('span');
      name.textContent = row.name + (row.mine ? (q.team ? ' (your team)' : ' (you)') : '');
      const score = document.createElement('strong');
      score.textContent = String(row.score);
      li.append(name, score);
      list.append(li);
    }
    ui.quizOptions.append(list);
    ui.quizResult.textContent = `Your score: ${q.yourScore ?? 0}`;
    if (q.team) ui.quizScore.textContent = `${q.team.name} is ${q.team.rank} of ${q.team.total}`;
    else if (q.style === 'game' && q.rank) ui.quizScore.textContent = `You are ${q.rank} of ${q.players}`;
    return;
  }

  const question = q.question;
  if (!question) return;
  ui.quizProgress.textContent = `Question ${q.index + 1} of ${q.total}`;
  ui.quizQuestion.textContent = question.text;
  if (quizLocalAnswer && quizLocalAnswer.questionId !== question.id) quizLocalAnswer = null;
  const local = quizLocalAnswer && quizLocalAnswer.questionId === question.id ? quizLocalAnswer.option : null;
  const chosen = Number.isInteger(q.yourAnswer) ? q.yourAnswer : local;
  const revealed = q.phase === 'revealed';
  question.options.forEach((text, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quiz-option';
    if (q.style === 'game') btn.classList.add(`tone-${i}`);
    if (chosen === i) btn.classList.add('chosen');
    if (revealed && q.correct === i) btn.classList.add('correct');
    if (revealed && chosen === i && q.correct !== i) btn.classList.add('wrong');
    btn.disabled = revealed || chosen !== null;
    btn.dataset.option = String(i);
    const letter = document.createElement('span');
    letter.className = 'letter';
    letter.textContent = (q.style === 'game' ? QUIZ_SHAPES[i] : QUIZ_LETTERS[i]) || String(i + 1);
    const label = document.createElement('span');
    label.textContent = text;
    btn.append(letter, label);
    btn.onclick = () => answerQuestion(question.id, i);
    ui.quizOptions.append(btn);
  });
  if (revealed) {
    const right = QUIZ_LETTERS[q.correct] || String((q.correct ?? 0) + 1);
    if (chosen === null) ui.quizResult.textContent = `Correct answer: ${right}.`;
    else if (chosen === q.correct) ui.quizResult.textContent = 'Correct! +1';
    else ui.quizResult.textContent = `Not this time. Correct answer: ${right}.`;
  } else if (chosen !== null) {
    ui.quizResult.textContent = 'Answer locked in.';
  } else {
    ui.quizResult.textContent = 'Choose your answer.';
  }
  ui.quizScore.textContent = `Your score: ${q.yourScore ?? 0}`;
  if (q.team) ui.quizScore.textContent += ` · ${q.team.name}`;
  if (q.style !== 'game') return;
  if (revealed) {
    ui.quizResult.textContent = chosen === q.correct ? `Correct! +${q.gained}` : chosen === null ? 'Out of time' : 'Not this time';
    if (q.rank && !q.team) ui.quizScore.textContent += ` · ${q.rank} of ${q.players}`;
  } else {
    const tick = () => {
      if (!clock.synced) return;
      const left = Math.max(0, Math.ceil((serverToPerf(q.closesAt) - performance.now()) / 1000));
      ui.quizProgress.textContent = `Question ${q.index + 1} of ${q.total} · ${left}s`;
    };
    tick();
    quizClock = setInterval(tick, 250);
  }
}

// Before the first question: the player picks a name. The box is kept as it is while typing.
function renderLobby(q) {
  ui.quizProgress.textContent = '';
  ui.quizQuestion.textContent = 'You are in! Watch the screen.';
  ui.quizScore.textContent = [q.name && `You are ${q.name}`, q.team?.name].filter(Boolean).join(' · ');
  ui.quizPlayer.hidden = true;
  if (document.getElementById('quiz-name')) return;
  const form = document.createElement('form');
  form.id = 'quiz-name';
  const input = document.createElement('input');
  input.maxLength = 20;
  input.placeholder = 'Your name';
  input.setAttribute('aria-label', 'Your name');
  input.autocomplete = 'nickname';
  const button = document.createElement('button');
  button.textContent = 'Use this name';
  form.append(input, button);
  form.onsubmit = async (event) => {
    event.preventDefault();
    try {
      const res = await fetch('/api/quiz/name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, name: input.value }),
      });
      const out = await res.json();
      if (out.ok) {
        conf.name = out.name;
        input.blur();
      }
      ui.quizResult.textContent = out.ok ? '' : out.error;
    } catch {
      ui.quizResult.textContent = 'Could not reach the laptop. Try again.';
    }
  };
  ui.quizOptions.replaceChildren(form);
}

async function answerQuestion(questionId, option) {
  const q = conf.quiz;
  if (!q?.active || q.phase !== 'question') return;
  if (Number.isInteger(q.yourAnswer) || (quizLocalAnswer && quizLocalAnswer.questionId === questionId)) return;
  quizLocalAnswer = { questionId, option };
  renderQuiz();
  try {
    const res = await fetch('/api/quiz/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, questionId, option }),
    });
    const out = await res.json().catch(() => ({}));
    if (out.ok) {
      if (conf.quiz) conf.quiz.yourAnswer = out.option ?? option;
      renderQuiz();
    } else {
      quizLocalAnswer = null;
      renderQuiz();
      ui.quizResult.textContent = out.error || 'Could not send the answer.';
    }
  } catch {
    quizLocalAnswer = null;
    renderQuiz();
    ui.quizResult.textContent = 'Could not reach the laptop. Try again.';
  }
}

// ---------- what the host asks for ----------

async function loadSettings() {
  try {
    const info = await (await fetch('/api/info', { cache: 'no-store' })).json();
    if (info.settings) {
      conf.lightMode = info.settings.lightMode === 'screen' ? 'screen' : 'auto';
      conf.video = info.settings.video === 'on' ? 'on' : 'off';
      conf.color = info.settings.color || 'white';
      conf.quality = info.settings.quality || 'low';
      conf.qualities = info.qualities || null;
      show.pattern = info.settings.pattern || 'all';
    }
    conf.mode = ['show', 'teams', 'quiz'].includes(info.mode) ? info.mode : 'show';
  } catch {
    /* keep the defaults: light only, camera light */
  }
  forceScreen = conf.lightMode === 'screen';
}

// The host can change the light mode, or turn video on and off, during the show.
async function applySettings() {
  forceScreen = conf.lightMode === 'screen';
  applyColor();

  if (needCamera() && !stream) {
    try {
      await openCamera();
      // This phone may have joined in a mode without the camera, so its light is untested.
      if (!torchWorked) {
        await testTorch();
        report();
      }
      relight();
    } catch {
      /* camera stays closed until the host changes a setting */
    }
  } else if (!needCamera() && stream) {
    // Nothing needs the camera now. Drop it to save battery.
    try { pc?.close(); } catch { /* already closed */ }
    pc = null;
    sender = null;
    track?.stop();
    stream = null;
    track = null;
    ui.selfview.srcObject = null;
  }

  if (conf.video === 'on' && track) {
    await applyQuality();
    if (!pc) await sendOffer();
  } else {
    try { pc?.close(); } catch { /* already closed */ }
    pc = null;
    sender = null;
    retries = 0;
    clearTimeout(retryTimer);
  }
}

// ---------- start ----------

// The page starts by itself, with no button. The camera prompt is the only thing
// the person sees. If the phone blocks the camera, the button below appears.
function cameraMessage(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Allow the camera, then tap here';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera found. Tap to try again';
  if (name === 'NotReadableError') return 'Camera is busy. Close other apps, then tap here';
  return 'Camera did not open. Tap to try again';
}

async function begin() {
  if (started || beginning) return;
  beginning = true;
  try {
    await loadSettings();
    applyColor();
    applyModeView();
    if (needCamera()) await openCamera();

    if (track) {
      await testTorch();
    } else {
      torchWorked = false;
    }

    await keepAwake();
    await syncClock(5);
    listen();
    // Only now is the phone really in the show. Before this point a failure can
    // be fixed by tapping the button, so nothing may mark the phone as started.
    started = true;
    beginning = false;
    await report();

    // Keep the clock fresh. Phone clocks drift during a long show.
    setInterval(() => {
      if (!started) return;
      syncClock(3).then(report);
    }, 10000);

    // Safari sometimes gives up on a closed event stream, for example after the
    // phone sleeps. Without this the phone would never hear a beat command again.
    setInterval(() => {
      if (!started) return;
      if (!speak || speak.readyState === EventSource.CLOSED) listen();
    }, 5000);
  } catch (err) {
    started = false;
    beginning = false;
    ui.recover.textContent = cameraMessage(err);
    ui.recover.hidden = false;
  }
}

ui.recover.onclick = () => {
  ui.recover.hidden = true;
  begin();
};

begin();

addEventListener('pagehide', () => {
  try { show.running = false; } catch {}
  try { track?.stop(); } catch {}
  try { speak?.close(); } catch {}
  try { pc?.close(); } catch {}
});
