// Settings export for Screen Display 2.0.
//
// 1.x keeps Canvas settings in the window's browser storage, which the native 2.0 app can't read.
// So 1.x also writes them, with the home page's settings, to settings-export.json in its settings
// folder whenever they change. 2.0 imports that file on its first start. The file never holds
// drawing notes, and the remote PIN is kept only as a salted scrypt hash, as 2.0 stores it.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE = 'settings-export.json';
const KIND = 'screen-display-settings';
const VERSION = 1;
const PENS = 9;
const WEB_TOOLS = ['custom', 'size', 'undo', 'clear', 'hide', 'penOnly', 'fullscreen', 'hideBar'];

const hashPin = (pin, salt = crypto.randomBytes(16).toString('hex')) =>
  ({ salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') });
const isHash = v => typeof v?.salt === 'string' && /^[0-9a-f]{32}$/.test(v.salt) && typeof v?.hash === 'string' && /^[0-9a-f]{64}$/.test(v.hash);

const int = (min, max) => v => Number.isInteger(v) && v >= min && v <= max ? v : undefined;
const num = (min, max) => v => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;
const bool = v => typeof v === 'boolean' ? v : undefined;
const str = max => v => typeof v === 'string' && v.length <= max ? v : undefined;
const color = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : undefined;
const oneOf = (...list) => v => list.includes(v) ? v : undefined;
const list = (item, max = 32) => v => Array.isArray(v) && v.length <= max && v.every(x => item(x) !== undefined) ? v : undefined;
const midiMap = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const [k, n] of Object.entries(v)) {
    if (/^[A-Za-z0-9]{1,20}$/.test(k) && (n === null || int(0, 127)(n) !== undefined)) out[k] = n;
  }
  return out;
};

// The Canvas settings 2.0 imports, under the keys 1.x uses (localStorage "sd.<key>").
const CANVAS = {
  pen: int(0, PENS - 1), size: num(0.5, 3), customColor: color, notify: bool, midiMap, midiIn: str(200),
  areaWidth: num(0.1, 1), areaSide: oneOf('left', 'center', 'right'),
  remoteOn: bool, remotePort: int(1024, 65535),
  notesSide: oneOf('left', 'right', 'top', 'bottom'), webPens: list(int(0, PENS - 1)), webTools: list(oneOf(...WEB_TOOLS)),
  cam: str(200), bgMode: oneOf('camera', 'blank'), bgColor: color,
  fit: oneOf('contain', 'cover', 'crop', 'fill'), crop: oneOf('left', 'right', 'top', 'bottom', 'center'),
};

// raw: { key: value } with the "sd." taken off and the values already parsed from JSON.
// previous: the canvas part of the last export, so an unchanged PIN keeps its hash.
function cleanCanvas(raw, previous = {}) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, check] of Object.entries(CANVAS)) {
    const v = check(raw[k]);
    if (v !== undefined) out[k] = v;
  }
  const pin = raw.remotePin;
  if (typeof pin === 'string' && /^\d{4,8}$/.test(pin)) {
    const old = previous.remotePin;
    const same = isHash(old) && crypto.timingSafeEqual(Buffer.from(hashPin(pin, old.salt).hash, 'hex'), Buffer.from(old.hash, 'hex'));
    out.remotePin = same ? old : hashPin(pin);
  }
  return out;
}

function cleanLauncher(launcher) {
  const out = {};
  if (['720', '1080', '4k'].includes(launcher?.ndiSize)) out.ndiSize = launcher.ndiSize;
  const c = launcher?.control;
  if (c && typeof c === 'object') {
    out.control = {
      on: c.on === true,
      port: int(1024, 65535)(c.port) ?? 8791,
      key: typeof c.key === 'string' && /^[A-Z0-9]{12}$/.test(c.key) ? c.key : '',
    };
  }
  return out;
}

function buildExport({ appVersion, launcher, canvas, now = new Date() }) {
  return {
    kind: KIND,
    version: VERSION,
    from: String(appVersion || ''),
    savedAt: now.toISOString(),
    launcher: cleanLauncher(launcher),
    // null until Canvas has been opened once on this version
    canvas: canvas && Object.keys(canvas).length ? canvas : null,
  };
}

function readExport(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
    return data?.kind === KIND ? data : null;
  } catch {
    return null;
  }
}

// Written to a temporary file and renamed, so 2.0 never reads half a file.
function writeExport(dir, data) {
  const file = path.join(dir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

module.exports = { FILE, KIND, VERSION, cleanCanvas, cleanLauncher, buildExport, readExport, writeExport, hashPin, isHash };
