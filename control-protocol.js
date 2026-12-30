'use strict';
// The Canopy control protocol: what Canopy (or any other show controller on the local network) may ask
// Screen Display to do, how it proves it has the pairing key, and which events a change of status makes.
// Nothing here opens a socket or touches a window, so it can be tested on its own. docs/canopy-control.md
// describes the messages.

const crypto = require('crypto');

const PROTOCOL = 1;
const DEFAULT_PORT = 8791;
const SERVICE_TYPE = '_screendisplay._tcp';
// No 0, O, 1 or I: the key is read off one screen and typed on another.
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const KEY_LENGTH = 12;

const AREA_WIDTHS = { full: 1, half: 0.5, third: 0.3333333 };
const AREA_SIDES = ['left', 'center', 'right'];
const BG_MODES = ['camera', 'blank'];
const FITS = ['contain', 'cover', 'crop', 'fill'];
const CROPS = ['left', 'right', 'top', 'bottom', 'center'];
const NOTE_SIZES = [12, 14, 15, 16, 18, 20, 22, 24, 28, 32, 36, 48];
const NOTE_SIDES = ['left', 'right', 'top', 'bottom'];
const NDI_SIZES = ['720', '1080', '4k'];
const BEAM_MODES = ['show', 'teams', 'quiz'];
const BEAM_COLORS = ['white', 'warm', 'red', 'blue'];
const MAX_NOTES = 20000;
const HEX = /^#[0-9a-fA-F]{6}$/;

function newKey() {
  const bytes = crypto.randomBytes(KEY_LENGTH);
  let k = '';
  for (const b of bytes) k += KEY_ALPHABET[b % KEY_ALPHABET.length];
  return k;
}

// What people type: any case, with or without dashes and spaces.
function normalizeKey(k) {
  return String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isKey(k) {
  const n = normalizeKey(k);
  return n.length === KEY_LENGTH && [...n].every(c => KEY_ALPHABET.includes(c));
}

function formatKey(k) {
  const n = normalizeKey(k);
  return n.match(/.{1,4}/g)?.join('-') || '';
}

function newNonce() { return crypto.randomBytes(16).toString('hex'); }

// The key never crosses the network: the client answers the server's nonce with an HMAC of it.
function proof(key, nonce) {
  return crypto.createHmac('sha256', normalizeKey(key)).update(String(nonce)).digest('hex');
}

function proofMatches(key, nonce, given) {
  if (typeof given !== 'string' || !/^[0-9a-f]{64}$/i.test(given)) return false;
  const want = Buffer.from(proof(key, nonce), 'hex');
  const got = Buffer.from(given.toLowerCase(), 'hex');
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

const bad = error => ({ ok: false, error });
const num = v => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const intIn = (v, lo, hi, dflt) => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = num(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
};

// Where a command goes: 'canvas' needs the Canvas window, 'main' is done by the app itself, 'client' is about
// this connection only.
const COMMANDS = {
  'status.get': { to: 'client' },
  'preview.start': { to: 'client' },
  'preview.stop': { to: 'client' },
  'canvas.open': { to: 'main' },
  'canvas.close': { to: 'main' },
  'canvas.output': { to: 'main' },
  'ndi.size': { to: 'main' },
  'pen.set': { to: 'canvas' },
  'pen.next': { to: 'canvas' },
  'pen.prev': { to: 'canvas' },
  'pen.eraser': { to: 'canvas' },
  'pen.color': { to: 'canvas' },
  'pen.size': { to: 'canvas' },
  'ink.undo': { to: 'canvas' },
  'ink.clear': { to: 'canvas' },
  'ink.hide': { to: 'canvas' },
  'ink.show': { to: 'canvas' },
  'ink.toggle': { to: 'canvas' },
  'area.set': { to: 'canvas' },
  'background.set': { to: 'canvas' },
  'notes.set': { to: 'canvas' },
  'notes.clear': { to: 'canvas' },
  'notes.size': { to: 'canvas' },
  'notes.side': { to: 'canvas' },
  'remote.set': { to: 'canvas' },
  'beam.open': { to: 'main' },
  'beam.close': { to: 'main' },
  'beam.mode': { to: 'main' },
  'beam.color': { to: 'main' },
  'beam.start': { to: 'main' },
  'beam.stop': { to: 'main' },
  'beam.flash': { to: 'main' },
  'beam.output': { to: 'main' },
};

// Checks a command from the network and returns only the fields it may carry, with defaults filled in.
function normalizeCommand(m) {
  if (!m || typeof m !== 'object') return bad('Not a command');
  const c = m.c;
  if (typeof c !== 'string' || !Object.prototype.hasOwnProperty.call(COMMANDS, c)) return bad('Unknown command');
  const out = { c };
  switch (c) {
    case 'preview.start': {
      const fps = intIn(m.fps, 1, 5, 2), width = intIn(m.width, 160, 960, 480);
      if (fps === null) return bad('fps is 1 to 5');
      if (width === null) return bad('width is 160 to 960');
      Object.assign(out, { fps, width });
      break;
    }
    case 'canvas.output': {
      const t = m.target === undefined || m.target === null ? '' : String(m.target);
      if (!(t === '' || t === 'window' || t === 'ndi' || t === 'syphon' || /^\d{1,20}$/.test(t))) return bad('Unknown output');
      out.target = t;
      break;
    }
    case 'ndi.size':
      if (!NDI_SIZES.includes(String(m.size))) return bad('NDI size is 720, 1080 or 4k');
      out.size = String(m.size);
      break;
    case 'pen.set':
      if (typeof m.name === 'string' && m.name.trim()) out.name = m.name.trim().slice(0, 60);
      else {
        const i = intIn(m.pen, 0, 99, null);
        if (i === null) return bad('Give a pen number or name');
        out.pen = i;
      }
      break;
    case 'pen.color':
      if (typeof m.color !== 'string' || !HEX.test(m.color)) return bad('Color is #rrggbb');
      out.color = m.color.toLowerCase();
      break;
    case 'pen.size': {
      const s = num(m.size);
      if (!Number.isFinite(s) || s < 0.5 || s > 3) return bad('Size is 0.5 to 3');
      out.size = Math.round(s * 10) / 10;
      break;
    }
    case 'area.set': {
      const w = m.width === undefined ? undefined : String(m.width);
      if (w !== undefined && !Object.prototype.hasOwnProperty.call(AREA_WIDTHS, w)) return bad('Width is full, half or third');
      if (m.side !== undefined && !AREA_SIDES.includes(m.side)) return bad('Side is left, center or right');
      if (w === undefined && m.side === undefined) return bad('Give a width or a side');
      if (w !== undefined) out.width = w;
      if (m.side !== undefined) out.side = m.side;
      break;
    }
    case 'background.set':
      if (m.mode !== undefined && !BG_MODES.includes(m.mode)) return bad('Background is camera or blank');
      if (m.color !== undefined && (typeof m.color !== 'string' || !HEX.test(m.color))) return bad('Color is #rrggbb');
      if (m.fit !== undefined && !FITS.includes(m.fit)) return bad('Fit is contain, cover, crop or fill');
      if (m.crop !== undefined && !CROPS.includes(m.crop)) return bad('Crop is left, right, top, bottom or center');
      for (const k of ['mode', 'fit', 'crop']) if (m[k] !== undefined) out[k] = m[k];
      if (m.color !== undefined) out.color = m.color.toLowerCase();
      if (Object.keys(out).length === 1) return bad('Give a mode, color, fit or crop');
      break;
    case 'notes.set':
      if (typeof m.text !== 'string') return bad('Give the notes text');
      if (m.text.length > MAX_NOTES) return bad(`Notes are at most ${MAX_NOTES} characters`);
      out.text = m.text;
      break;
    case 'notes.size': {
      const s = num(m.size);
      if (!NOTE_SIZES.includes(s)) return bad(`Notes size is one of ${NOTE_SIZES.join(', ')}`);
      out.size = s;
      break;
    }
    case 'notes.side':
      if (!NOTE_SIDES.includes(m.side)) return bad('Side is left, right, top or bottom');
      out.side = m.side;
      break;
    case 'remote.set':
      if (typeof m.on !== 'boolean') return bad('Give on: true or false');
      out.on = m.on;
      break;
    case 'beam.mode':
      if (!BEAM_MODES.includes(m.mode)) return bad('Mode is show, teams or quiz');
      out.mode = m.mode;
      break;
    case 'beam.color':
      if (!BEAM_COLORS.includes(m.color)) return bad('Color is white, warm, red or blue');
      out.color = m.color;
      break;
    case 'beam.start': {
      const bpm = intIn(m.bpm, 40, 240, 120), beats = intIn(m.beats, 1, 500, 64), flashes = intIn(m.flashes, 1, 4, 1);
      if (bpm === null) return bad('BPM is 40 to 240');
      if (beats === null) return bad('Beats is 1 to 500');
      if (flashes === null) return bad('Flashes is 1 to 4');
      Object.assign(out, { bpm, beats, flashes });
      break;
    }
    case 'beam.flash': {
      const ms = intIn(m.ms, 30, 2500, 120);
      if (ms === null) return bad('Flash length is 30 to 2500 ms');
      out.ms = ms;
      break;
    }
    case 'beam.output':
      if (m.kind !== 'ndi' && m.kind !== 'syphon') return bad('Output is ndi or syphon');
      if (typeof m.on !== 'boolean') return bad('Give on: true or false');
      Object.assign(out, { kind: m.kind, on: m.on });
      break;
  }
  return { ok: true, cmd: out, to: COMMANDS[c].to };
}

// The beat show Beam's own Start button sends, for a steady tempo: one flash a beat, a quarter of the beat long.
function beamShow({ bpm, beats, flashes }) {
  const beatMs = Math.round(60000 / bpm);
  return {
    beats: Array.from({ length: beats }, (_, i) => i * beatMs),
    beatMs,
    onMs: Math.max(30, Math.min(2500, Math.round(beatMs / 4))),
    flashes,
    leadMs: 3000,
  };
}

// The events one status makes when it follows another. Both are the status Canopy receives.
function statusEvents(prev, next) {
  const ev = [];
  if (!prev || !next) return ev;
  const add = (name, detail) => ev.push(detail === undefined ? { name } : { name, detail });
  const pc = prev.canvas || {}, nc = next.canvas || {};
  if (!pc.open && nc.open) add('canvas.opened');
  if (pc.open && !nc.open) add('canvas.closed');
  if (pc.open && nc.open) {
    if (!pc.hidden && nc.hidden) add('ink.hidden');
    if (pc.hidden && !nc.hidden) add('ink.shown');
    const pp = pc.pen || {}, np = nc.pen || {};
    if (pp.index !== np.index || pp.color !== np.color) add('pen.changed', { index: np.index, name: np.name, color: np.color });
    const pv = (pc.remote && pc.remote.viewers) || 0, nv = (nc.remote && nc.remote.viewers) || 0;
    if (nv > pv) add('remote.viewerJoined', { viewers: nv });
    if (nv < pv) add('remote.viewerLeft', { viewers: nv });
  }
  const po = prev.output || {}, no = next.output || {};
  const lost = o => Boolean(o.wanted) && o.target !== o.wanted;
  if (po.target !== no.target) add('output.changed', { from: po.target || '', to: no.target || '' });
  if (!lost(po) && lost(no)) add('output.lost', { wanted: no.wanted, error: no.error || '' });
  if (lost(po) && !lost(no) && no.wanted) add('output.back', { target: no.target });
  const pb = prev.beam || {}, nb = next.beam || {};
  if (!pb.open && nb.open) add('beam.opened');
  if (pb.open && !nb.open) add('beam.closed');
  if (pb.open && nb.open) {
    if (pb.mode && nb.mode && pb.mode !== nb.mode) add('beam.modeChanged', { mode: nb.mode });
    if (Number.isInteger(pb.phones) && Number.isInteger(nb.phones) && pb.phones !== nb.phones) {
      add('beam.phonesChanged', { phones: nb.phones });
    }
  }
  return ev;
}

module.exports = {
  PROTOCOL, DEFAULT_PORT, SERVICE_TYPE, KEY_LENGTH, AREA_WIDTHS, NOTE_SIZES, COMMANDS,
  newKey, normalizeKey, isKey, formatKey, newNonce, proof, proofMatches,
  normalizeCommand, beamShow, statusEvents,
};
