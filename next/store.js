// What the app saves, and the checks on everything that comes from a file.
const fs = require('fs');
const pins = require('./pin');
const path = require('path');
const { accents } = require('./tokens');
const { cleanShow } = require('./switcher');

const APP_NAME = 'Screen Display';
const MAX_LOGO = 1_400_000; // characters, about a 1 MB picture
const PENS = 9; // same order as 1.x: MIDI notes refer to pens by position
const WEB_TOOLS = ['custom', 'size', 'undo', 'clear', 'hide', 'penOnly', 'fullscreen', 'hideBar'];

const str = max => v => typeof v === 'string' && v.trim() !== '' && v.length <= max ? v.trim() : undefined;
const oneOf = (...list) => v => list.includes(v) ? v : undefined;
const num = (min, max) => v => typeof v === 'number' && v >= min && v <= max ? v : undefined;
const int = (min, max) => v => Number.isInteger(v) && v >= min && v <= max ? v : undefined;
const bool = v => typeof v === 'boolean' ? v : undefined;
const color = v => /^#[0-9a-f]{6}$/i.test(v) ? v : undefined;
const text = max => v => typeof v === 'string' && v.length <= max ? v : undefined;
const list = item => v => Array.isArray(v) && v.length <= 32 && v.every(x => item(x) !== undefined) ? v : undefined;
const logo = v => v === '' || (typeof v === 'string' && v.length <= MAX_LOGO && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v)) ? v : undefined;
const midiMap = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return;
  return Object.fromEntries(Object.entries(v).filter(([k, n]) => /^[A-Za-z0-9]{1,20}$/.test(k) && (n === null || int(0, 127)(n) !== undefined)));
};

// [check, default]. A value that fails its check is replaced by the default.
const PROFILE = {
  name: [str(60), 'My organization'],
  outputName: [str(40), APP_NAME],
  accent: [oneOf(...Object.keys(accents)), 'green'],
  theme: [oneOf('dark', 'light'), 'dark'],
  logo: [logo, ''],
};

// Canvas settings, under the keys 1.x used (localStorage "sd.<key>").
const CANVAS = {
  pen: int(0, PENS - 1), size: num(0.5, 3), customColor: color, notify: bool, midiMap, midiIn: str(200),
  areaWidth: num(0.1, 1), areaSide: oneOf('left', 'center', 'right'),
  remoteOn: bool, remotePort: int(1024, 65535), remotePin: v => pins.VALID.test(v) ? pins.hashPin(v) : pins.isHash(v) ? { salt: v.salt, hash: v.hash } : undefined,
  notesSide: oneOf('left', 'right', 'top', 'bottom'), webPens: list(int(0, PENS - 1)), webTools: list(oneOf(...WEB_TOOLS)),
  cam: str(200), bgMode: oneOf('camera', 'blank'), bgColor: color,
  fit: oneOf('contain', 'cover', 'crop', 'fill'), crop: oneOf('left', 'right', 'top', 'bottom', 'center'),
};

// Beam's join code on the pictures, and whether Beam was left on.
const BEAM = {
  on: [bool, false], mode: [oneOf('off', 'corner', 'full'), 'off'], corner: [oneOf('br', 'bl', 'tr', 'tl'), 'br'],
  size: [oneOf('small', 'medium', 'large'), 'medium'], caption: [text(28), 'Scan to join'], showUrl: [bool, false],
};
const cleanBeam = input => Object.fromEntries(Object.entries(BEAM).map(([k, [check, fallback]]) => [k, check(input?.[k]) ?? fallback]));

function cleanProfile(input) {
  return Object.fromEntries(Object.entries(PROFILE).map(([k, [check, fallback]]) => [k, check(input?.[k]) ?? fallback]));
}

function cleanCanvas(input) {
  return Object.fromEntries(Object.entries(CANVAS)
    .map(([k, check]) => [k, check(input?.[k])]).filter(([, v]) => v !== undefined));
}

// storage: the raw 1.x localStorage strings. launcher: the parsed 1.x launcher.json, if any.
function fromV1(storage, launcher) {
  const parsed = {};
  for (const [key, raw] of Object.entries(storage)) {
    if (!key.startsWith('sd.')) continue;
    try { parsed[key.slice(3)] = JSON.parse(raw); } catch { /* 1.x ignored unreadable values too */ }
  }
  return { canvas: cleanCanvas(parsed), ndiSize: oneOf('720', '1080', '4k')(launcher?.ndiSize) ?? '1080' };
}

// show (sources, scenes, routing) is null until main has seeded it from the Canvas settings.
const fresh = () => ({ version: 1, profile: cleanProfile(), canvas: {}, ndiSize: '1080', imported: false, show: null, beam: cleanBeam(), ...cleanRun() });

// What the app was doing, so a restart comes back to it.
const OVERRIDES = ['', 'black', 'logo', 'test'];
function cleanRun(s) {
  const o = s?.outputs;
  return {
    outputs: { display: typeof o?.display === 'string' && /^(window|\d{1,20})$/.test(o.display) ? o.display : '', ndi: o?.ndi === true, syphon: o?.syphon === true },
    override: OVERRIDES.includes(s?.override) ? s.override : '',
    countdowns: Object.fromEntries(Object.entries(s?.countdowns || {}).filter(([k, v]) => /^[a-z0-9]{1,16}$/i.test(k) && Number.isFinite(v)).slice(0, 32)),
    sound: typeof s?.sound === 'string' && s.sound.length <= 200 ? s.sound : '',
    live: s?.live === true, setup: s?.setup === true,
    showId: typeof s?.showId === 'string' && /^[a-z0-9]{1,16}$/i.test(s.showId) ? s.showId : '',
    quiz: Array.isArray(s?.quiz) ? s.quiz.slice(0, 100) : null, // this show's questions
    quizPending: s?.quizPending === true, // Beam does not have them yet
  };
}

// A saved show: the switcher's part and Beam's quiz questions. Never the PIN or the profile.
const showFile = (show, quiz) => JSON.stringify({ kind: 'screen-display-show', version: 1, show: cleanShow(show), quiz: cleanRun({ quiz }).quiz }, null, 2);
function readShowFile(text) {
  const data = JSON.parse(text);
  if (data?.kind !== 'screen-display-show' || data.version !== 1) throw new Error('That file is not a show.');
  return { show: cleanShow(data.show), quiz: cleanRun(data).quiz };
}

// An unreadable file is set aside, never overwritten.
function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return fresh();
    throw e;
  }
  try {
    const s = JSON.parse(text);
    if (s?.version !== 1) throw new Error('unknown version');
    return { version: 1, profile: cleanProfile(s.profile), canvas: cleanCanvas(s.canvas), ndiSize: s.ndiSize, imported: s.imported === true, show: s.show ? cleanShow(s.show) : null, beam: cleanBeam(s.beam), ...cleanRun(s) };
  } catch {
    fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
    return fresh();
  }
}

function save(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 }); // private: PIN hash and settings
  fs.renameSync(file + '.tmp', file);
}

// A profile file carries the organization only: no PIN, no device ids.
const exportProfile = profile => JSON.stringify({ kind: 'screen-display-profile', version: 1, profile: cleanProfile(profile) }, null, 2);

function importProfile(text) {
  if (text.length > MAX_LOGO + 10_000) throw new Error('That file is too large to be a profile.');
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('That file is not a profile.'); }
  if (data?.kind !== 'screen-display-profile' || data.version !== 1) throw new Error('That file is not a profile.');
  return cleanProfile(data.profile);
}

// The phone page, named for the organization instead of the 1.x product.
function remotePage(html, name) {
  const safe = name.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  return html.replace(/<svg class="brand-mark"[\s\S]*?<\/svg>/g, '').replace(/Lifepoint Canvas/g, () => safe);
}

module.exports = { cleanRun, showFile, readShowFile, cleanBeam, APP_NAME, MAX_LOGO, remotePage, cleanCanvas, cleanProfile, fromV1, load, save, exportProfile, importProfile };
