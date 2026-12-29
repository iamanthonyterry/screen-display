// Lifepoint Beam server.
// Two servers:
//   http  :8080  console on the laptop (no certificate warning) + certificate install page
//   https :8443  phone page (phones need https before they give camera access)
// With public-domain HTTPS, phones use a public certificate and skip the setup page.
// The server passes only small text messages. Video goes phone -> laptop browser directly.

import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { X509Certificate, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { WebSocketServer } from 'ws';
import publicDomainConfig from './electron/public-domain.cjs';
import syphonModule from '../syphon.js';

// Keep the show running if one operation fails. Log the error and go on, so a
// single bad request or video frame does not stop the server.
function logProcessError(kind, err) {
  const text = err?.stack || String(err);
  console.error(`\n  [${new Date().toISOString()}] ${kind}: ${text}\n`);
}
process.on('unhandledRejection', (reason) => logProcessError('Unhandled promise rejection', reason));
process.on('uncaughtException', (err) => logProcessError('Uncaught error', err));

const { PUBLIC_DOMAIN_FILE, certFile, keyFile, normalizePublicDomain, publicDomainFile, readPublicDomain, writePublicSettings, verifyPublicCert, verifyPublicTrust } = publicDomainConfig;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');
// The desktop app keeps its certificates in the user data folder, outside the
// app bundle, so it can write them.
const CERT_DIR = process.env.BEAM_CERT_DIR || path.join(HERE, 'certs');
const CERT_FILE = certFile(CERT_DIR);
const KEY_FILE = keyFile(CERT_DIR);
const HTTP_PORT = Number(process.env.PORT_HTTP || 8080);
const HTTPS_PORT = Number(process.env.PORT_HTTPS || 8443);
let LAN_IP = pickIp(); // followNetwork() changes this when the laptop joins another network
const scrypt = promisify(scryptCallback);

// Public-domain HTTPS uses a configured domain and a certificate from a public
// authority. It skips the phone setup page and never makes a local certificate.
const PUBLIC_SETTING = readPublicDomain(CERT_DIR);
if (PUBLIC_SETTING.error) {
  console.error(`\n  Public-domain HTTPS setting (${PUBLIC_SETTING.source}): ${PUBLIC_SETTING.error}\n`);
  process.exit(1);
}
const PUBLIC_DOMAIN = PUBLIC_SETTING.domain;
const PUBLIC_HTTPS = Boolean(PUBLIC_DOMAIN);
const HTTPS_PORT_SUFFIX = HTTPS_PORT === 443 ? '' : `:${HTTPS_PORT}`;
const PUBLIC_JOIN_URL = PUBLIC_HTTPS ? `https://${PUBLIC_DOMAIN}${HTTPS_PORT_SUFFIX}/join` : '';
const joinUrl = () => (PUBLIC_HTTPS ? PUBLIC_JOIN_URL : `https://${LAN_IP}:${HTTPS_PORT}/join`);
const setupUrl = () => (PUBLIC_HTTPS ? PUBLIC_JOIN_URL : `http://${LAN_IP}:${HTTP_PORT}/join`);

// Addresses that belong to this laptop. The first host PIN may only be set from
// one of them, so a guest on the Wi-Fi cannot lock the dashboard first.
const LOCAL_ADDRS = new Set();
function readLocalAddrs() {
  LOCAL_ADDRS.clear();
  LOCAL_ADDRS.add('127.0.0.1').add('::1');
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4') LOCAL_ADDRS.add(a.address);
  }
}
readLocalAddrs();
const LOCAL_HOSTNAMES = new Set(['localhost', os.hostname().toLowerCase(), `${os.hostname().toLowerCase()}.local`]);

const CLIENTS = new Map(); // id -> { id, ua, platform, caps, res|null, seen, index, name, group }
const CONSOLES = new Set(); // open console event streams
// Screen Display 2.0 takes the phone video itself. While it listens, no dashboard gets offers,
// so a second one cannot take the pictures away.
const VIDEO_TAKERS = new Set();
const tally = { program: new Set(), preview: new Set() };
const tallyFor = (id) => (tally.program.has(id) ? 'tallyProgram' : tally.preview.has(id) ? 'tallyPreview' : 'tallyOff');
// The organization's name on the phone pages. The certificate names are left as installed.
const BRAND = String(process.env.BEAM_BRAND || '').slice(0, 60);

// ---------- host PIN ----------
// Other devices need the host PIN to control the show. The PIN is kept as a salted
// hash in the certificate folder, so it stays after a restart. Unlocking gives this
// browser a cookie, and every control route checks it. Until a PIN is set, only this
// laptop can control the show. The desktop app has its own token, so its window is
// never locked out, not even by a forgotten PIN or a server restart.
const APP_TOKEN = process.env.BEAM_APP_TOKEN || '';
const PIN_FILE = process.env.BEAM_PIN_FILE || path.join(CERT_DIR, 'host-pin.json');
const hostAuth = { salt: '', hash: '', tokens: new Set() };

try {
  const saved = JSON.parse(await readFile(PIN_FILE, 'utf8'));
  if (typeof saved?.salt === 'string' && typeof saved?.hash === 'string') {
    hostAuth.salt = saved.salt;
    hostAuth.hash = saved.hash;
  }
} catch {
  /* no PIN set yet */
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at < 1) continue;
    const key = part.slice(0, at).trim();
    try {
      out[key] = decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      out[key] = part.slice(at + 1).trim();
    }
  }
  return out;
}

const isApp = (req) => Boolean(APP_TOKEN) && parseCookies(req).beam_host === APP_TOKEN;

function isHost(req) {
  if (isApp(req)) return true;
  if (!hostAuth.hash) return isLocalRequest(req);
  const token = parseCookies(req).beam_host;
  return Boolean(token && hostAuth.tokens.has(token));
}

function isLocalRequest(req) {
  const addr = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return LOCAL_ADDRS.has(addr);
}

// The dashboard uses a local address or the laptop host name. Reject other
// Host names so a public site cannot use DNS rebinding to change the domain.
function isLocalHost(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!host) return false;
  let hostname;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  hostname = hostname.replace(/^\[|\]$/g, '');
  return LOCAL_ADDRS.has(hostname) || LOCAL_HOSTNAMES.has(hostname) || (Boolean(PUBLIC_DOMAIN) && hostname === PUBLIC_DOMAIN);
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function grantHost(res) {
  const token = randomBytes(24).toString('hex');
  hostAuth.tokens.add(token);
  if (hostAuth.tokens.size > 100) hostAuth.tokens.delete(hostAuth.tokens.values().next().value);
  res.setHeader('Set-Cookie', `beam_host=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${res.req?.socket.encrypted ? '; Secure' : ''}`);
}

function closeConsoles() {
  for (const res of CONSOLES) {
    try {
      res.end();
    } catch {
      /* already gone */
    }
  }
  CONSOLES.clear();
}

async function setHostPin(pin) {
  hostAuth.tokens.clear();
  if (!pin) {
    hostAuth.salt = '';
    hostAuth.hash = '';
    try {
      await unlink(PIN_FILE);
    } catch {
      /* no file */
    }
    return;
  }
  const salt = randomBytes(16).toString('hex');
  hostAuth.salt = salt;
  hostAuth.hash = (await scrypt(String(pin), salt, 32)).toString('hex');
  await writeFile(PIN_FILE, JSON.stringify({ salt, hash: hostAuth.hash }), { mode: 0o600 });
  closeConsoles();
  closeNdiSockets();
}

async function pinMatches(pin) {
  if (!hostAuth.hash) return false;
  const fromPin = await scrypt(String(pin), hostAuth.salt, 32);
  const saved = Buffer.from(hostAuth.hash, 'hex');
  return saved.length === fromPin.length && timingSafeEqual(saved, fromPin);
}

// One PIN guess at a time, with a longer wait after each wrong guess. A burst
// of parallel guesses therefore cannot skip the delay.
let unlockQueue = Promise.resolve();
let failedUnlocks = 0;
let lastUnlockAt = 0;

function tryUnlock(pin) {
  const run = unlockQueue.then(async () => {
    if (Date.now() - lastUnlockAt > 5 * 60 * 1000) failedUnlocks = 0;
    lastUnlockAt = Date.now();
    if (failedUnlocks > 0) {
      const wait = Math.min(4000, 350 * 2 ** (failedUnlocks - 1));
      await new Promise((r) => setTimeout(r, wait));
    }
    const ok = await pinMatches(pin);
    if (ok) {
      failedUnlocks = 0;
      return true;
    }
    failedUnlocks = Math.min(failedUnlocks + 1, 6);
    return false;
  });
  unlockQueue = run.catch(() => {});
  return run;
}

// Settings the host sets once and every phone follows, including phones that join later.
// video: 'off' is the default. Phones still open the camera to use the light, but
// they send no video, so the Wi-Fi stays free for many phones.
const settings = { lightMode: 'auto', video: 'off', pattern: 'all', color: 'white', quality: 'low' };

// Each phone gets a number when it joins. The patterns use it, so phones next to
// each other do not always blink at the same time.
let nextIndex = 1;
const PATTERNS = ['all', 'alternate', 'rolling', 'random'];

// Video presets. The phone asks its camera for this size, and the link carries
// at most this much picture each second. Keep these numbers in order: they are
// 640x480, 960x540 and 1280x720.
// The bitrate is what the size needs, not less: a low cap makes the phone send a
// smaller picture than asked for.
const QUALITIES = {
  low: { width: 640, height: 480, fps: 15, bitrate: 1_200_000 },
  medium: { width: 960, height: 540, fps: 20, bitrate: 2_500_000 },
  high: { width: 1280, height: 720, fps: 24, bitrate: 4_000_000 },
};
const COLORS = ['white', 'warm', 'red', 'blue'];

// ---------- app modes: light show, team picker, quiz ----------
// The light show is the default. The team picker deals phones into teams at
// random. The quiz sends a question to the phones, takes one answer from each
// phone, and keeps a score for each phone.
const MODES = ['show', 'teams', 'quiz'];
const TEAM_COLORS = ['#5aa9ff', '#ff7a59', '#38d39f', '#f5c451', '#c084fc', '#ff5c8a', '#4dd4e8', '#a3e635', '#fb923c', '#f87171', '#818cf8', '#2dd4bf'];
const MAX_TEAMS = 12;
const MAX_QUESTIONS = 100;

function defaultTeamNames(count) {
  return Array.from({ length: count }, (_, i) => `Team ${i + 1}`);
}

const beam = {
  mode: 'show',
  teams: { count: 4, names: defaultTeamNames(4), dealt: false },
  // answers: question id -> { phone id: option index }
  quiz: { questions: [], active: false, index: -1, phase: 'idle', answers: {}, nextId: 1 },
};

// ---------- saved show state ----------
// Keep the show settings, team names and quiz questions in the certificate
// folder, so a restart or a server crash does not lose them. Quiz scores are
// written to a separate results file at the scoreboard and at the end.
const STATE_FILE = process.env.BEAM_STATE_FILE || path.join(CERT_DIR, 'show-state.json');
const QUIZ_RESULTS_FILE = process.env.BEAM_QUIZ_RESULTS_FILE || path.join(CERT_DIR, 'quiz-results.json');
let stateSaveError = '';

function cleanSavedQuestion(item, usedIds, nextIdRef) {
  const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const options = (Array.isArray(item?.options) ? item.options : [])
    .map((o) => String(o ?? '').replace(/\s+/g, ' ').trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 4);
  if (!text || options.length < 2) return null;
  let correct = Number(item?.correct);
  if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) correct = 0;
  let id = String(item?.id ?? '');
  if (!/^q\d+$/.test(id) || usedIds.has(id)) {
    id = `q${nextIdRef.value++}`;
  } else {
    nextIdRef.value = Math.max(nextIdRef.value, Number(id.slice(1)) + 1);
  }
  usedIds.add(id);
  return { id, text, options, correct };
}

function loadState() {
  let saved;
  try {
    saved = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') logProcessError('Could not read the saved show state', err);
    return;
  }
  if (!saved || typeof saved !== 'object') return;
  const s = saved.settings && typeof saved.settings === 'object' ? saved.settings : {};
  if (s.lightMode === 'screen' || s.lightMode === 'auto') settings.lightMode = s.lightMode;
  if (s.video === 'on' || s.video === 'off') settings.video = s.video;
  if (PATTERNS.includes(s.pattern)) settings.pattern = s.pattern;
  if (COLORS.includes(s.color)) settings.color = s.color;
  if (QUALITIES[s.quality]) settings.quality = s.quality;

  const t = saved.teams && typeof saved.teams === 'object' ? saved.teams : {};
  const count = Number(t.count);
  if (Number.isInteger(count) && count >= 2 && count <= MAX_TEAMS) {
    const rawNames = Array.isArray(t.names) ? t.names : [];
    beam.teams.count = count;
    beam.teams.names = Array.from({ length: count }, (_, i) => cleanTeamName(rawNames[i], i));
  }

  const q = saved.quiz && typeof saved.quiz === 'object' ? saved.quiz : {};
  const usedIds = new Set();
  const nextIdRef = { value: Math.max(1, Math.trunc(Number(q.nextId) || 1)) };
  const questions = [];
  for (const item of Array.isArray(q.questions) ? q.questions.slice(0, MAX_QUESTIONS) : []) {
    const clean = cleanSavedQuestion(item, usedIds, nextIdRef);
    if (clean) questions.push(clean);
  }
  beam.quiz.questions = questions;
  beam.quiz.nextId = nextIdRef.value;
}

function stateToSave() {
  return {
    version: 1,
    settings: { ...settings },
    teams: { count: beam.teams.count, names: [...beam.teams.names] },
    quiz: {
      questions: beam.quiz.questions.map((x) => ({ id: x.id, text: x.text, options: [...x.options], correct: x.correct })),
      nextId: beam.quiz.nextId,
    },
  };
}

// Write to a temp file first, then rename it into place, so a stop in the
// middle of a write never leaves a half-saved state file.
function saveState() {
  try {
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(stateToSave(), null, 2), { mode: 0o600 });
    renameSync(tmp, STATE_FILE);
    stateSaveError = '';
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg !== stateSaveError) logProcessError('Could not save the show state', err);
    stateSaveError = msg;
  }
}

function saveQuizResults() {
  if (!beam.quiz.questions.length) return;
  try {
    const tmp = `${QUIZ_RESULTS_FILE}.${process.pid}.tmp`;
    const data = {
      savedAt: new Date().toISOString(),
      questions: beam.quiz.questions.map((x) => ({ text: x.text, options: [...x.options], correct: x.correct })),
      scores: scoreboard().map((r) => ({ name: r.name, score: r.score, online: r.online })),
    };
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, QUIZ_RESULTS_FILE);
  } catch (err) {
    logProcessError('Could not save the quiz results', err);
  }
}

loadState();

const shortPhoneId = (id) => String(id || '').replace(/-/g, '').slice(-4).toUpperCase();
const phoneLabel = (entry) => entry.name || `${entry.platform || 'Phone'} ${shortPhoneId(entry.id)}`;

// Each phone gets a random silly game name when it joins. The host can still
// change it in Name and group. Names stay unique among the connected phones.
const SILLY_FIRST = [
  'Wobbly', 'Sneaky', 'Giggling', 'Sleepy', 'Fuzzy', 'Bouncy', 'Grumpy', 'Sparkly',
  'Soggy', 'Cheeky', 'Dizzy', 'Fluffy', 'Zippy', 'Clumsy', 'Jolly', 'Peppy',
  'Squishy', 'Twirly', 'Muddy', 'Snappy', 'Wiggly', 'Chirpy', 'Dozy', 'Nifty',
];
const SILLY_SECOND = [
  'Pickle', 'Penguin', 'Noodle', 'Llama', 'Donut', 'Sock', 'Waffle', 'Badger',
  'Pancake', 'Taco', 'Muffin', 'Goose', 'Potato', 'Narwhal', 'Cactus', 'Pretzel',
  'Otter', 'Banana', 'Pigeon', 'Sprinkle', 'Biscuit', 'Turnip', 'Walrus', 'Flamingo',
];

function newSillyName(excludeId = '') {
  const used = new Set();
  for (const c of CLIENTS.values()) {
    if (c.id !== excludeId && c.name) used.add(c.name);
  }
  for (let i = 0; i < 60; i += 1) {
    const a = SILLY_FIRST[Math.floor(Math.random() * SILLY_FIRST.length)];
    const b = SILLY_SECOND[Math.floor(Math.random() * SILLY_SECOND.length)];
    const name = `${a} ${b}`;
    if (!used.has(name)) return name;
  }
  return `${SILLY_FIRST[Math.floor(Math.random() * SILLY_FIRST.length)]} ${Math.floor(Math.random() * 90 + 10)}`;
}

function newEntry(id, ua) {
  return {
    id, ua, platform: platformOf(ua), caps: null, res: null, seen: Date.now(),
    index: 0, name: newSillyName(), group: null, team: null,
  };
}

function teamInfo(index) {
  if (!Number.isInteger(index) || index < 0 || index >= beam.teams.count) return null;
  return {
    number: index + 1,
    name: beam.teams.names[index] || `Team ${index + 1}`,
    color: TEAM_COLORS[index % TEAM_COLORS.length],
    total: beam.teams.count,
  };
}

function teamsState() {
  const teams = [];
  for (let i = 0; i < beam.teams.count; i += 1) {
    const members = [];
    for (const entry of CLIENTS.values()) {
      if (entry.team === i) members.push({ id: entry.id, name: phoneLabel(entry), online: Boolean(entry.res) });
    }
    teams.push({
      number: i + 1,
      name: beam.teams.names[i] || `Team ${i + 1}`,
      color: TEAM_COLORS[i % TEAM_COLORS.length],
      members,
    });
  }
  return { count: beam.teams.count, names: [...beam.teams.names], dealt: beam.teams.dealt, teams };
}

function scoreFor(phoneId) {
  let score = 0;
  for (const q of beam.quiz.questions) {
    const answers = beam.quiz.answers[q.id];
    if (answers && answers[phoneId] === q.correct) score += 1;
  }
  return score;
}

function scoreboard() {
  const rows = [];
  for (const entry of CLIENTS.values()) {
    rows.push({ id: entry.id, name: phoneLabel(entry), score: scoreFor(entry.id), online: Boolean(entry.res) });
  }
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return rows;
}

function currentQuestion() {
  const q = beam.quiz.questions[beam.quiz.index];
  return q || null;
}

function publicQuestion(q) {
  return q ? { id: q.id, text: q.text, options: [...q.options] } : null;
}

function phoneQuizState(entry) {
  const q = beam.quiz.active ? currentQuestion() : null;
  const answers = q ? beam.quiz.answers[q.id] || {} : {};
  const state = {
    active: beam.quiz.active,
    phase: beam.quiz.phase,
    index: beam.quiz.index,
    total: beam.quiz.questions.length,
    question: q ? publicQuestion(q) : null,
    yourAnswer: q && Number.isInteger(answers[entry.id]) ? answers[entry.id] : null,
    yourScore: scoreFor(entry.id),
    correct: beam.quiz.active && beam.quiz.phase === 'revealed' && q ? q.correct : null,
    answeredCount: Object.keys(answers).length,
  };
  if (beam.quiz.active && beam.quiz.phase === 'scores') {
    state.scores = scoreboard().slice(0, 12).map((r) => ({ name: r.name, score: r.score, mine: r.id === entry.id }));
  }
  return state;
}

function quizConsoleState() {
  const q = beam.quiz.active ? currentQuestion() : null;
  const answers = q ? beam.quiz.answers[q.id] || {} : {};
  const counts = q ? q.options.map((_, i) => Object.values(answers).filter((a) => a === i).length) : [];
  const responses = q
    ? Object.entries(answers).map(([id, option]) => {
        const entry = CLIENTS.get(id);
        return { id, name: entry ? phoneLabel(entry) : shortPhoneId(id), option };
      })
    : [];
  return {
    active: beam.quiz.active,
    phase: beam.quiz.phase,
    index: beam.quiz.index,
    total: beam.quiz.questions.length,
    questions: beam.quiz.questions.map((x) => ({ id: x.id, text: x.text, options: [...x.options], correct: x.correct })),
    question: q ? { id: q.id, text: q.text, options: [...q.options], correct: q.correct } : null,
    counts,
    answered: Object.keys(answers).length,
    responses,
    scores: scoreboard(),
  };
}

function sendToPhone(entry, msg) {
  if (entry?.res) sseSend(entry.res, 'command', msg);
}

function sendModeToPhone(entry) {
  if (!entry?.res) return;
  sendToPhone(entry, { action: 'mode', mode: beam.mode });
  if (beam.mode === 'teams') sendToPhone(entry, { action: 'team', team: teamInfo(entry.team) });
  if (beam.mode === 'quiz') sendToPhone(entry, { action: 'quiz', quiz: phoneQuizState(entry) });
}

function pushModeToConsoles() {
  toConsoles('mode', { mode: beam.mode });
  toConsoles('teams', teamsState());
  toConsoles('quiz', quizConsoleState());
}

function pushTeams() {
  toConsoles('teams', teamsState());
  for (const entry of CLIENTS.values()) sendToPhone(entry, { action: 'team', team: teamInfo(entry.team) });
}

function pushQuiz() {
  toConsoles('quiz', quizConsoleState());
  for (const entry of CLIENTS.values()) {
    if (entry.res) sendToPhone(entry, { action: 'quiz', quiz: phoneQuizState(entry) });
  }
}

function cleanTeamName(value, index) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 24) || `Team ${index + 1}`;
}

// Shuffle the phones in random order, then deal them one by one. Team sizes
// stay even, and no phone knows its team until the host presses Shuffle.
function shuffleTeams() {
  const online = [...CLIENTS.values()].filter((entry) => entry.res);
  for (let i = online.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [online[i], online[j]] = [online[j], online[i]];
  }
  online.forEach((entry, i) => {
    entry.team = i % beam.teams.count;
  });
  for (const entry of CLIENTS.values()) {
    if (!entry.res || !Number.isInteger(entry.team)) entry.team = null;
  }
  beam.teams.dealt = online.length > 0;
  pushTeams();
}

// A phone that joins after the deal goes to the team with the fewest phones.
function autoAssignTeam(entry) {
  if (beam.mode !== 'teams' || !beam.teams.dealt || Number.isInteger(entry.team)) return false;
  const sizes = Array.from({ length: beam.teams.count }, () => 0);
  for (const other of CLIENTS.values()) {
    if (Number.isInteger(other.team) && other.team < beam.teams.count) sizes[other.team] += 1;
  }
  let best = 0;
  for (let i = 1; i < sizes.length; i += 1) if (sizes[i] < sizes[best]) best = i;
  entry.team = best;
  return true;
}

// ---------- NDI output ----------
// NDI needs a native library, so a web page cannot send it alone. The dashboard
// draws the program feed into a canvas and sends the pixels here over a socket.
// This server hands them to the NDI library, which publishes them on the network.

const ndi = {
  grandi: null,
  sender: null,
  available: false,
  on: false,
  name: 'Lifepoint Beam',
  width: 0,
  height: 0,
  fps: 25,
  frames: 0,
  bytes: 0,
  startedAt: 0,
  lastFrameAt: 0,
  error: '',
  latest: null,
  loop: null,
  sending: false,
  decoding: false,
};

async function loadNdi() {
  if (ndi.grandi) return ndi.grandi;
  try {
    const mod = await import('grandi');
    const grandi = mod.default;
    if (!grandi.isSupportedCPU()) throw new Error('NDI is not supported on this computer');
    grandi.initialize();
    ndi.grandi = grandi;
    ndi.available = true;
    ndi.error = '';
    return grandi;
  } catch (err) {
    ndi.available = false;
    ndi.error = String(err?.message || err);
    return null;
  }
}

async function sendLatestFrame() {
  if (!ndi.sender) return;
  // If the dashboard stops sending pictures, stop the source. A frozen frame on
  // the network is worse than no source.
  if (ndi.lastFrameAt && Date.now() - ndi.lastFrameAt > 5000) {
    stopNdi();
    return;
  }
  if (!ndi.latest || ndi.sending) return;
  ndi.sending = true;
  const { width, height, data } = ndi.latest;
  try {
    await ndi.sender.video({
      xres: width,
      yres: height,
      frameRateN: ndi.fps,
      frameRateD: 1,
      pictureAspectRatio: width / height,
      fourCC: ndi.grandi.FourCC.RGBA,
      frameFormatType: ndi.grandi.FrameType.Progressive,
      lineStrideBytes: width * 4,
      data,
    });
    ndi.frames += 1;
  } catch (err) {
    ndi.error = String(err?.message || err);
  } finally {
    ndi.sending = false;
  }
}

function ndiLoop() {
  clearInterval(ndi.loop);
  ndi.loop = setInterval(sendLatestFrame, Math.round(1000 / ndi.fps));
}

async function startNdi() {
  const grandi = await loadNdi();
  if (!grandi) return { ok: false, error: ndi.error || 'NDI is not available' };
  if (ndi.sender) return { ok: true, name: ndi.sender.sourceName() };
  // A new start cancels the delayed stop from an earlier closed dashboard socket.
  clearTimeout(ndiStopTimer);
  ndiStopTimer = null;
  try {
    ndi.sender = await grandi.send({ name: ndi.name, clockVideo: false });
    ndi.on = true;
    ndi.frames = 0;
    ndi.bytes = 0;
    ndi.startedAt = Date.now();
    ndi.lastFrameAt = Date.now();
    ndi.error = '';
    ndiLoop();
    return { ok: true, name: ndi.sender.sourceName() };
  } catch (err) {
    ndi.error = String(err?.message || err);
    ndi.on = false;
    return { ok: false, error: ndi.error };
  }
}

function stopNdi() {
  clearInterval(ndi.loop);
  ndi.loop = null;
  clearTimeout(ndiStopTimer);
  ndiStopTimer = null;
  try {
    ndi.sender?.destroy();
  } catch {
    /* already gone */
  }
  ndi.sender = null;
  ndi.on = false;
  ndi.latest = null;
  ndi.frames = 0;
  ndi.bytes = 0;
  ndi.startedAt = 0;
  ndi.lastFrameAt = 0;
  return { ok: true };
}

function ndiStatus() {
  const seconds = ndi.startedAt ? (Date.now() - ndi.startedAt) / 1000 : 0;
  return {
    available: ndi.available,
    on: ndi.on,
    name: ndi.sender ? ndi.sender.sourceName() : ndi.name,
    frames: ndi.frames,
    fps: ndi.fps,
    width: ndi.width,
    height: ndi.height,
    rate: seconds > 0 ? ndi.bytes / seconds / (1024 * 1024) : 0,
    error: ndi.error,
  };
}

// ---------- Syphon output (macOS) ----------
// The dashboard sends the same pictures to this server for NDI and Syphon. The
// server passes them to a Syphon server named "Lifepoint Beam". Syphon needs the
// macOS framework from node-syphon.
const syphon = { available: false, on: false, name: 'Lifepoint Beam', frames: 0, startedAt: 0, lastFrameAt: 0, error: '' };

function loadSyphon() {
  const a = syphonModule.available();
  syphon.available = Boolean(a.ok);
  syphon.error = a.ok ? '' : (a.error || 'Syphon is not available');
  return syphon.available;
}

function startSyphon() {
  if (!loadSyphon()) return { ok: false, error: syphon.error || 'Syphon is not available' };
  const r = syphonModule.start(syphon.name);
  if (!r.ok) {
    syphon.error = r.error || 'Could not start Syphon';
    return { ok: false, error: syphon.error };
  }
  clearTimeout(ndiStopTimer);
  ndiStopTimer = null;
  syphon.on = true;
  syphon.frames = 0;
  syphon.startedAt = Date.now();
  syphon.lastFrameAt = Date.now();
  syphon.error = '';
  return { ok: true, name: syphon.name };
}

function stopSyphon() {
  try {
    syphonModule.stop();
  } catch {
    /* already gone */
  }
  syphon.on = false;
  syphon.frames = 0;
  syphon.startedAt = 0;
  syphon.lastFrameAt = 0;
  return { ok: true };
}

function syphonStatus() {
  return {
    available: syphon.available,
    on: syphon.on,
    name: syphon.name,
    frames: syphon.frames,
    error: syphon.error,
  };
}

// Syphon wants BGRA, top row first. sharp gives us RGBA.
function rgbaToBgra(rgba) {
  const out = Buffer.allocUnsafe(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    out[i] = rgba[i + 2];
    out[i + 1] = rgba[i + 1];
    out[i + 2] = rgba[i];
    out[i + 3] = rgba[i + 3];
  }
  return out;
}

function publishSyphon(rgba, width, height) {
  if (!syphon.on) return;
  if (syphonModule.publish(rgbaToBgra(rgba), width, height)) {
    syphon.frames += 1;
    syphon.lastFrameAt = Date.now();
  }
}

const ndiSockets = new Set();
let ndiStopTimer = null;

function closeNdiSockets() {
  for (const socket of ndiSockets) {
    try {
      socket.close();
    } catch {
      /* already gone */
    }
  }
  ndiSockets.clear();
}

// One socket per dashboard. Text messages set the frame rate. Binary messages are
// one JPEG picture, which is about 60 KB instead of 3.7 MB of raw pixels. Only the
// newest picture is kept, so a slow sender cannot build up a queue.
function handleNdiSocket(socket) {
  ndiSockets.add(socket);
  clearTimeout(ndiStopTimer);
  ndiStopTimer = null;

  socket.on('close', () => {
    ndiSockets.delete(socket);
    if (ndiSockets.size > 0) return;
    // A reload closes and reopens the socket, so wait a moment before stopping.
    // A real close of the page stops the source.
    ndiStopTimer = setTimeout(() => {
      if (ndiSockets.size !== 0) return;
      if (ndi.on) stopNdi();
      if (syphon.on) stopSyphon();
    }, 3000);
  });

  socket.on('message', async (data, isBinary) => {
    if (!isBinary) {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'format') {
          const fps = Math.min(60, Math.max(1, Number(msg.fps) || 25));
          if (fps !== ndi.fps) {
            ndi.fps = fps;
            if (ndi.on) ndiLoop();
          }
        }
      } catch {
        /* ignore bad control messages */
      }
      return;
    }
    if ((!ndi.on && !syphon.on) || ndi.decoding) return;
    ndi.decoding = true;
    try {
      const { data: pixels, info } = await sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (ndi.on) {
        ndi.latest = { width: info.width, height: info.height, data: pixels };
        ndi.width = info.width;
        ndi.height = info.height;
        ndi.bytes += data.length;
        ndi.lastFrameAt = Date.now();
      }
      if (syphon.on) publishSyphon(pixels, info.width, info.height);
    } catch (err) {
      ndi.error = String(err?.message || err);
      syphon.error = String(err?.message || err);
    } finally {
      ndi.decoding = false;
    }
  });
}

function pickIp() {
  if (process.env.HOST_IP) return process.env.HOST_IP;
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) found.push({ name, address: a.address });
    }
  }
  const wifi = found.find((c) => c.name === 'en0');
  return (wifi || found[0])?.address || '127.0.0.1';
}

function platformOf(ua = '') {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  return 'Other';
}

// ---------- small helpers ----------

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const parts = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        parts.length = 0;
        reject(new Error('body too large'));
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sseOpen(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1000\n\n');
}

function sseSend(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* the stream is gone; close handlers will clean up */
  }
}

function toConsoles(event, data) {
  for (const res of CONSOLES) sseSend(res, event, data);
}

// With hundreds of phones, each phone reports its state every few seconds. Send
// the phone list to the dashboard at most three times a second, so the dashboard
// does not redraw the whole list for every phone.
let stateTimer = null;
function queueState() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    toConsoles('state', deviceList());
  }, 300);
}

// Tells every connected phone the same timeline. The beats are offsets in ms
// from startAt, so all phones work from one clock: this server's clock.
// The number a phone uses for the patterns: its group if the host set one,
// otherwise its join order.
function patternIndex(entry) {
  return Number.isInteger(entry.group) ? entry.group : entry.index || 0;
}

function startShowOnPhones(beats, onMs, leadMs, extras = {}) {
  const startAt = Date.now() + leadMs;
  const clean = beats.map(Number).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b).slice(0, 5000);
  const flashes = [1, 2, 3, 4].includes(Number(extras.flashes)) ? Number(extras.flashes) : 1;
  let beatMs = Number(extras.beatMs) > 0 ? Number(extras.beatMs) : 0;
  if (!beatMs) {
    if (clean.length > 1) {
      const gaps = [];
      for (let i = 1; i < clean.length; i += 1) gaps.push(clean[i] - clean[i - 1]);
      gaps.sort((a, b) => a - b);
      beatMs = gaps[Math.floor(gaps.length / 2)] || 500;
    } else {
      beatMs = 500;
    }
  }
  beatMs = Math.min(4000, Math.max(120, Math.round(beatMs)));
  const lastBeat = clean[clean.length - 1] || 0;
  const endOffset = lastBeat + ((flashes - 1) * beatMs) / flashes + onMs;
  let sent = 0;
  for (const entry of CLIENTS.values()) {
    if (!entry.res) continue;
    sseSend(entry.res, 'command', {
      action: 'schedule',
      startAt,
      beats: clean,
      onMs,
      flashes,
      beatMs,
      pattern: settings.pattern,
      index: patternIndex(entry),
    });
    sent += 1;
  }
  return { startAt, sent, beats: clean.length, lastBeat, onMs, flashes, beatMs, endOffset };
}

function deviceList() {
  return [...CLIENTS.values()].map((c) => ({
    id: c.id,
    platform: c.platform,
    ua: c.ua,
    caps: c.caps || null,
    online: Boolean(c.res),
    seen: c.seen,
    index: c.index || 0,
    name: c.name || '',
    group: Number.isInteger(c.group) ? c.group : null,
  }));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveFile(res, filePath) {
  try {
    let buf = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    if (BRAND && ext === '.html') {
      const safe = BRAND.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
      buf = buf.toString('utf8').replace(/<svg class="brand-mark"[\s\S]*?<\/svg>/g, '').replace(/Lifepoint Beam(?! Test CA| Local Test)/g, () => safe);
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

// ---------- request handling ----------

async function handle(req, res, scheme) {
  const url = new URL(req.url, `${scheme}://${req.headers.host || 'localhost'}`);
  const route = url.pathname;

  // --- pages ---
  // with a certificate, the dashboard is also reachable encrypted, for control from another device
  if (PUBLIC_HTTPS && route === '/console' && scheme === 'https') return serveFile(res, path.join(PUBLIC_DIR, 'console.html'));
  if (route === '/' || route === '/console') {
    // The dashboard is for the laptop. A phone that opens it gets only the app
    // name. Over https this address is the show page, so it is not gated.
    if (scheme === 'http' && /iPhone|iPad|iPod|Android|Mobile/i.test(req.headers['user-agent'] || '')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'mobile.html'));
    }
    return serveFile(res, path.join(PUBLIC_DIR, scheme === 'https' ? 'join.html' : 'console.html'));
  }
  // One code for the phones. Over plain http it opens the setup page, which
  // installs the certificate and then hands over to the show over https.
  // Public-domain mode skips that page and goes straight to the public https URL.
  if (route === '/join') {
    if (PUBLIC_HTTPS && scheme === 'http') return redirect(res, PUBLIC_JOIN_URL);
    return serveFile(res, path.join(PUBLIC_DIR, scheme === 'https' ? 'join.html' : 'setup.html'));
  }
  if (route === '/out') return serveFile(res, path.join(PUBLIC_DIR, 'out.html'));
  if (route === '/install' || route === '/setup.html') {
    if (PUBLIC_HTTPS) return redirect(res, PUBLIC_JOIN_URL);
    return serveFile(res, path.join(PUBLIC_DIR, 'setup.html'));
  }

  if (route === '/ca.crt') {
    if (PUBLIC_HTTPS) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('Public-domain HTTPS mode does not use a local certificate.');
    }
    const file = path.join(CERT_DIR, 'ca.crt');
    if (!existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('No certificate yet. Run make-cert.sh first.');
    }
    const buf = await readFile(file);
    res.writeHead(200, {
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Disposition': 'attachment; filename="LifepointBeamCA.crt"',
      'Cache-Control': 'no-store',
    });
    return res.end(buf);
  }

  // --- api ---
  if (route === '/api/info') {
    return json(res, 200, {
      lanIp: LAN_IP,
      httpPort: HTTP_PORT,
      httpsPort: HTTPS_PORT,
      publicDomain: PUBLIC_DOMAIN,
      consoleUrl: `http://${LAN_IP}:${HTTP_PORT}/console`,
      joinUrl: joinUrl(),
      setupUrl: setupUrl(),
      settings: { ...settings },
      mode: beam.mode,
      teams: { count: beam.teams.count, names: [...beam.teams.names] },
      qualities: QUALITIES,
      locked: Boolean(hostAuth.hash),
      host: isHost(req),
      now: Date.now(),
    });
  }

  if (route === '/qr') {
    const data = url.searchParams.get('data') || '';
    const size = Math.min(1200, Math.max(120, Number(url.searchParams.get('size')) || 280));
    if (url.searchParams.get('format') === 'png') {
      const png = await QRCode.toBuffer(data, { type: 'png', margin: 1, width: size, errorCorrectionLevel: 'M' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(png);
    }
    const svg = await QRCode.toString(data, { type: 'svg', margin: 0, width: size, errorCorrectionLevel: 'M' });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(svg);
  }

  // The phone uses this to learn the offset between its clock and the server clock.
  if (route === '/api/time') {
    return json(res, 200, { t: Date.now() });
  }

  if (route === '/api/unlock' && req.method === 'POST') {
    const body = await readBody(req);
    if (!hostAuth.hash) return json(res, 200, { ok: true, locked: false });
    // with a certificate, a PIN from another device is only taken encrypted
    if (PUBLIC_DOMAIN && !req.socket.encrypted && !isLocalRequest(req)) return json(res, 403, { ok: false, error: `Open https://${PUBLIC_DOMAIN}${HTTPS_PORT_SUFFIX}/console to enter the PIN.` });
    if (!(await tryUnlock(String(body.pin ?? '').trim()))) {
      return json(res, 401, { ok: false, error: 'Wrong PIN' });
    }
    grantHost(res);
    return json(res, 200, { ok: true, locked: true });
  }

  // Phones need these routes to join and to send video. Everything else that
  // changes the show belongs to the host.
  const phoneApi =
    route === '/api/report' ||
    route === '/api/signal' ||
    route === '/api/quiz/answer' ||
    (route === '/api/events' && url.searchParams.get('console') !== '1');
  if (route.startsWith('/api/') && !phoneApi && !isHost(req)) {
    return json(res, 401, { ok: false, error: 'locked' });
  }

  if (route === '/api/domain' && req.method === 'GET') {
    return json(res, 200, {
      mode: PUBLIC_HTTPS ? 'public' : 'local',
      domain: PUBLIC_DOMAIN,
      managedByEnv: PUBLIC_SETTING.source === 'BEAM_PUBLIC_DOMAIN',
      local: isLocalRequest(req) && isLocalHost(req),
      joinUrl: joinUrl(),
      certPresent: existsSync(CERT_FILE),
      keyPresent: existsSync(KEY_FILE),
    });
  }

  if (route === '/api/domain' && req.method === 'POST') {
    if (!isLocalRequest(req) || !isLocalHost(req)) {
      return json(res, 403, { ok: false, error: 'Change domain settings on the laptop.' });
    }
    if (!isSameOrigin(req)) {
      return json(res, 403, { ok: false, error: 'Change domain settings from the Lifepoint Beam dashboard.' });
    }
    if (PUBLIC_SETTING.source === 'BEAM_PUBLIC_DOMAIN') {
      return json(res, 409, {
        ok: false,
        error: 'The domain is set by BEAM_PUBLIC_DOMAIN. Remove that environment variable to change it here.',
      });
    }
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      const tooLarge = String(err?.message || '').includes('body too large');
      return json(res, tooLarge ? 413 : 400, {
        ok: false,
        error: tooLarge ? 'The certificate or key file is too large.' : 'The request could not be read.',
      });
    }
    if (body?.mode === 'local') {
      try {
        await unlink(publicDomainFile(CERT_DIR));
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return json(res, 500, { ok: false, error: `Could not remove ${PUBLIC_DOMAIN_FILE}: ${err?.message || err}` });
        }
      }
      return json(res, 200, { ok: true, mode: 'local' });
    }
    let domain;
    try {
      domain = normalizePublicDomain(body?.domain);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
    if (!domain) {
      return json(res, 400, { ok: false, error: 'Enter a domain name, for example show.example.com.' });
    }
    const certText = typeof body?.cert === 'string' ? body.cert.trim() : '';
    const keyText = typeof body?.key === 'string' ? body.key.trim() : '';
    let certPem;
    let keyPem;
    try {
      if (certText) certPem = `${certText}\n`;
      else if (existsSync(CERT_FILE)) certPem = await readFile(CERT_FILE, 'utf8');
      else return json(res, 400, { ok: false, error: 'Choose the certificate chain file.' });
      if (keyText) keyPem = `${keyText}\n`;
      else if (existsSync(KEY_FILE)) keyPem = await readFile(KEY_FILE, 'utf8');
      else return json(res, 400, { ok: false, error: 'Choose the private key file.' });
    } catch (err) {
      return json(res, 500, { ok: false, error: `Could not read the current certificate files: ${err?.message || err}` });
    }
    const checked = verifyPublicCert({ cert: certPem, key: keyPem, domain });
    if (!checked.ok) return json(res, 400, { ok: false, error: checked.error });
    const trusted = await verifyPublicTrust({ cert: certPem, key: keyPem, domain });
    if (!trusted.ok) return json(res, 400, { ok: false, error: trusted.error });
    try {
      await writePublicSettings(CERT_DIR, { cert: certPem, key: keyPem, domain });
    } catch (err) {
      return json(res, 500, { ok: false, error: `Could not save the domain settings: ${err?.message || err}` });
    }
    return json(res, 200, { ok: true, mode: 'public', domain });
  }

  if (route === '/api/events') {
    const ua = req.headers['user-agent'] || '';
    if (url.searchParams.get('console') === '1') {
      CONSOLES.add(res);
      sseOpen(res);
      sseSend(res, 'state', deviceList());
      sseSend(res, 'mode', { mode: beam.mode });
      sseSend(res, 'teams', teamsState());
      sseSend(res, 'quiz', quizConsoleState());
      if (url.searchParams.get('video') === '1') VIDEO_TAKERS.add(res);
      req.on('close', () => { CONSOLES.delete(res); VIDEO_TAKERS.delete(res); });
      return;
    }
    const id = (url.searchParams.get('id') || '').slice(0, 64);
    if (!id) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('missing id');
    }
    const entry = CLIENTS.get(id) || newEntry(id, ua);
    entry.ua = ua;
    entry.platform = platformOf(ua);
    entry.res = res;
    entry.seen = Date.now();
    if (!entry.index) entry.index = nextIndex++;
    CLIENTS.set(id, entry);
    const dealt = autoAssignTeam(entry);
    sseOpen(res);
    sseSend(res, 'hello', { id, index: entry.index, name: phoneLabel(entry) });
    sseSend(res, 'command', { action: 'lightMode', mode: settings.lightMode });
    sseSend(res, 'command', { action: 'video', on: settings.video === 'on' });
    sseSend(res, 'command', { action: 'pattern', pattern: settings.pattern, index: patternIndex(entry) });
    sseSend(res, 'command', { action: 'color', color: settings.color });
    sseSend(res, 'command', { action: 'quality', quality: settings.quality });
    sendModeToPhone(entry);
    sendToPhone(entry, { action: tallyFor(id) });
    if (dealt) pushTeams();
    queueState();
    req.on('close', () => {
      const current = CLIENTS.get(id);
      if (current && current.res === res) {
        current.res = null;
        queueState();
        if (beam.mode === 'teams') toConsoles('teams', teamsState());
      }
    });
    return;
  }

  if (route === '/api/report' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').slice(0, 64);
    if (!id) return json(res, 400, { error: 'missing id' });
    const ua = req.headers['user-agent'] || '';
    const entry = CLIENTS.get(id) || newEntry(id, ua);
    entry.ua = ua;
    entry.platform = platformOf(ua);
    if (!entry.index) entry.index = nextIndex++;
    entry.caps = body.caps || null;
    entry.seen = Date.now();
    CLIENTS.set(id, entry);
    if (autoAssignTeam(entry)) pushTeams();
    queueState();
    return json(res, 200, { ok: true });
  }

  if (route === '/api/signal' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').slice(0, 64);
    if (!id) return json(res, 400, { error: 'missing id' });
    // offerId lets the phone drop an answer for an offer it already replaced.
    const offerId = String(body.offerId || '').slice(0, 32);
    if (body.kind === 'offer') {
      const offer = { id, sdp: body.sdp, offerId };
      if (VIDEO_TAKERS.size) for (const res of VIDEO_TAKERS) sseSend(res, 'offer', offer);
      else toConsoles('offer', offer);
    } else if (body.kind === 'answer') {
      const entry = CLIENTS.get(id);
      if (entry?.res) sseSend(entry.res, 'answer', { sdp: body.sdp, offerId });
    }
    return json(res, 200, { ok: true });
  }

  if (route === '/api/start' && req.method === 'POST') {
    const body = await readBody(req);
    const beats = Array.isArray(body.beats) ? body.beats : [];
    if (!beats.length) return json(res, 400, { error: 'no beats' });
    const onMs = Math.min(2500, Math.max(30, Number(body.onMs) || 120));
    const flashes = [1, 2, 3, 4].includes(Number(body.flashes)) ? Number(body.flashes) : 1;
    const beatMs = Number(body.beatMs) > 0 ? Math.min(4000, Math.max(120, Number(body.beatMs))) : 0;
    const leadMs = Math.min(15000, Math.max(500, Number(body.leadMs) || 3000));
    return json(res, 200, { ok: true, ...startShowOnPhones(beats, onMs, leadMs, { flashes, beatMs }) });
  }

  // MIDI clock follow: the dashboard sends short windows of beats, all aligned
  // to one startAt. A phone swaps its future beats for the new window, so a
  // tempo change takes effect without cutting the beat that is on now.
  if (route === '/api/clock' && req.method === 'POST') {
    const body = await readBody(req);
    const startAt = Math.round(Number(body.startAt) || 0);
    const now = Date.now();
    if (!Number.isFinite(startAt) || startAt < now - 1000 || startAt > now + 60000) {
      return json(res, 400, { ok: false, error: 'bad start time' });
    }
    const beats = (Array.isArray(body.beats) ? body.beats : [])
      .map(Number)
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 60000)
      .sort((a, b) => a - b)
      .slice(0, 500);
    if (!beats.length) return json(res, 400, { ok: false, error: 'no beats' });
    const onMs = Math.min(2500, Math.max(30, Number(body.onMs) || 120));
    const flashes = [1, 2, 3, 4].includes(Number(body.flashes)) ? Number(body.flashes) : 1;
    const beatMs = Math.min(4000, Math.max(120, Number(body.beatMs) || 500));
    const beatOffset = Math.max(0, Math.trunc(Number(body.beatOffset) || 0));
    let sent = 0;
    for (const entry of CLIENTS.values()) {
      if (!entry.res) continue;
      sseSend(entry.res, 'command', {
        action: 'clock',
        startAt,
        beats,
        onMs,
        flashes,
        beatMs,
        beatOffset,
        pattern: settings.pattern,
        index: patternIndex(entry),
      });
      sent += 1;
    }
    return json(res, 200, { ok: true, sent, startAt, count: beats.length, beatOffset });
  }

  // A single flash now, with a small lead. Used for MIDI notes; it does not
  // replace the beat show that may be running.
  if (route === '/api/flash' && req.method === 'POST') {
    const body = await readBody(req);
    const onMs = Math.min(2500, Math.max(30, Number(body.onMs) || 120));
    const leadMs = Math.min(1000, Math.max(20, Number(body.leadMs) || 60));
    const at = Date.now() + leadMs;
    let sent = 0;
    for (const entry of CLIENTS.values()) {
      if (!entry.res) continue;
      sseSend(entry.res, 'command', { action: 'flashNow', at, onMs });
      sent += 1;
    }
    return json(res, 200, { ok: true, at, onMs, sent });
  }

  if (route === '/api/calibrate' && req.method === 'POST') {
    const body = await readBody(req);
    const interval = Math.min(5000, Math.max(250, Number(body.interval) || 1000));
    const count = Math.min(120, Math.max(2, Number(body.count) || 20));
    const beats = Array.from({ length: count }, (_, i) => i * interval);
    const leadMs = Math.min(15000, Math.max(500, Number(body.leadMs) || 3000));
    return json(res, 200, { ok: true, ...startShowOnPhones(beats, 200, leadMs, { flashes: 1, beatMs: interval }) });
  }

  if (route === '/api/ndi') {
    return json(res, 200, ndiStatus());
  }

  if (route === '/api/ndi/start' && req.method === 'POST') {
    return json(res, 200, await startNdi());
  }

  if (route === '/api/ndi/stop' && req.method === 'POST') {
    return json(res, 200, stopNdi());
  }

  if (route === '/api/syphon') {
    return json(res, 200, syphonStatus());
  }

  if (route === '/api/syphon/start' && req.method === 'POST') {
    return json(res, 200, startSyphon());
  }

  if (route === '/api/syphon/stop' && req.method === 'POST') {
    return json(res, 200, stopSyphon());
  }

      if (route === '/api/video' && req.method === 'POST') {
      const body = await readBody(req);
      settings.video = body.video === 'on' ? 'on' : 'off';
      saveState();
      for (const entry of CLIENTS.values()) {
        if (entry.res) sseSend(entry.res, 'command', { action: 'video', on: settings.video === 'on' });
      }
      return json(res, 200, { ok: true, video: settings.video });
    }

    if (route === '/api/quality' && req.method === 'POST') {
      const body = await readBody(req);
      settings.quality = QUALITIES[body.quality] ? body.quality : 'low';
      saveState();
      for (const entry of CLIENTS.values()) {
        if (entry.res) sseSend(entry.res, 'command', { action: 'quality', quality: settings.quality });
      }
      return json(res, 200, { ok: true, quality: settings.quality });
    }

    if (route === '/api/pattern' && req.method === 'POST') {
      const body = await readBody(req);
      settings.pattern = PATTERNS.includes(body.pattern) ? body.pattern : 'all';
      saveState();
      for (const entry of CLIENTS.values()) {
        if (entry.res) sseSend(entry.res, 'command', { action: 'pattern', pattern: settings.pattern, index: patternIndex(entry) });
      }
      return json(res, 200, { ok: true, pattern: settings.pattern });
    }


  if (route === '/api/device' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').slice(0, 64);
    const entry = CLIENTS.get(id);
    if (!entry) return json(res, 404, { ok: false, error: 'Phone not found' });

    let group = Number.isInteger(entry.group) ? entry.group : null;
    if ('group' in body) {
      const raw = String(body.group ?? '').trim();
      if (raw === '') group = null;
      else if (/^\d{1,3}$/.test(raw)) group = Number(raw);
      else return json(res, 400, { ok: false, error: 'Group must be a number from 0 to 999' });
    }
    let name = entry.name || '';
    if ('name' in body) {
      const raw = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 24);
      name = raw || newSillyName(entry.id);
    }

    entry.name = name;
    entry.group = group;
    // A new group changes the phone's pattern number at once, even mid-show.
    if (entry.res) {
      sseSend(entry.res, 'command', { action: 'pattern', pattern: settings.pattern, index: patternIndex(entry) });
      sseSend(entry.res, 'command', { action: 'name', name: phoneLabel(entry) });
    }
    queueState();
    return json(res, 200, { ok: true, name, group });
  }

  // One click removes every phone that is not connected now, so the list stays
  // clear after people leave. Active phones are not touched.
  if (route === '/api/prune' && req.method === 'POST') {
    let removed = 0;
    for (const [id, entry] of CLIENTS) {
      if (!entry.res) {
        CLIENTS.delete(id);
        removed += 1;
      }
    }
    if (removed) queueState();
    if (removed && beam.mode === 'teams') pushTeams();
    return json(res, 200, { ok: true, removed });
  }

  // ---------- app mode, teams and quiz ----------

  if (route === '/api/mode' && req.method === 'POST') {
    const body = await readBody(req);
    const mode = MODES.includes(body.mode) ? body.mode : 'show';
    if (mode !== beam.mode) {
      if (beam.mode === 'show' && mode !== 'show') {
        // Leaving the light show: stop any beat show on the phones.
        for (const entry of CLIENTS.values()) sendToPhone(entry, { action: 'stopBeats' });
      }
      if (beam.mode === 'quiz' && mode !== 'quiz' && beam.quiz.active) {
        beam.quiz.active = false;
        beam.quiz.phase = 'idle';
      }
      beam.mode = mode;
    }
    pushModeToConsoles();
    for (const entry of CLIENTS.values()) sendModeToPhone(entry);
    return json(res, 200, { ok: true, mode: beam.mode, teams: teamsState(), quiz: quizConsoleState() });
  }

  if (route === '/api/teams/config' && req.method === 'POST') {
    const body = await readBody(req);
    const count = Number(body.count);
    if (!Number.isInteger(count) || count < 2 || count > MAX_TEAMS) {
      return json(res, 400, { ok: false, error: `Choose 2 to ${MAX_TEAMS} teams.` });
    }
    const rawNames = Array.isArray(body.names) ? body.names : [];
    beam.teams.count = count;
    beam.teams.names = Array.from({ length: count }, (_, i) => cleanTeamName(rawNames[i], i));
    saveState();
    for (const entry of CLIENTS.values()) {
      if (Number.isInteger(entry.team) && entry.team >= count) entry.team = null;
    }
    pushTeams();
    return json(res, 200, { ok: true, teams: teamsState() });
  }

  if (route === '/api/teams/shuffle' && req.method === 'POST') {
    if (beam.mode !== 'teams') return json(res, 409, { ok: false, error: 'Switch to Team picker first.' });
    shuffleTeams();
    return json(res, 200, { ok: true, teams: teamsState() });
  }

  if (route === '/api/quiz' && req.method === 'POST') {
    const body = await readBody(req);
    const op = String(body.op || '');

    if (op === 'save') {
      if (beam.quiz.active) return json(res, 400, { ok: false, error: 'End the quiz before you edit the questions.' });
      const raw = Array.isArray(body.questions) ? body.questions.slice(0, MAX_QUESTIONS) : [];
      const questions = [];
      for (const item of raw) {
        const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const options = (Array.isArray(item?.options) ? item.options : [])
          .map((o) => String(o ?? '').replace(/\s+/g, ' ').trim().slice(0, 120))
          .filter(Boolean)
          .slice(0, 4);
        if (!text && !options.some(Boolean)) continue;
        if (!text) return json(res, 400, { ok: false, error: 'Each question needs question text.' });
        if (options.length < 2) return json(res, 400, { ok: false, error: 'Each question needs at least two answers.' });
        let correct = Number(item?.correct);
        if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) correct = 0;
        questions.push({ id: `q${beam.quiz.nextId++}`, text, options, correct });
      }
      beam.quiz.questions = questions;
      beam.quiz.answers = {};
      beam.quiz.active = false;
      beam.quiz.phase = 'idle';
      beam.quiz.index = -1;
      saveState();
      pushQuiz();
      return json(res, 200, { ok: true, quiz: quizConsoleState() });
    }

    if (op === 'start') {
      if (!beam.quiz.questions.length) return json(res, 400, { ok: false, error: 'Add at least one question first.' });
      beam.quiz.active = true;
      beam.quiz.index = 0;
      beam.quiz.phase = 'question';
      beam.quiz.answers = {};
      pushQuiz();
      return json(res, 200, { ok: true, quiz: quizConsoleState() });
    }

    if (op === 'reveal') {
      if (!beam.quiz.active) return json(res, 400, { ok: false, error: 'Start the quiz first.' });
      beam.quiz.phase = 'revealed';
      pushQuiz();
      return json(res, 200, { ok: true, quiz: quizConsoleState() });
    }

    if (op === 'next') {
      if (!beam.quiz.active) return json(res, 400, { ok: false, error: 'Start the quiz first.' });
      if (beam.quiz.index + 1 < beam.quiz.questions.length) {
        beam.quiz.index += 1;
        beam.quiz.phase = 'question';
      } else {
        beam.quiz.phase = 'scores';
      }
      if (beam.quiz.phase === 'scores') saveQuizResults();
      pushQuiz();
      return json(res, 200, { ok: true, quiz: quizConsoleState() });
    }

    if (op === 'scores') {
      if (!beam.quiz.active) return json(res, 400, { ok: false, error: 'Start the quiz first.' });
      beam.quiz.phase = 'scores';
      saveQuizResults();
      pushQuiz();
      return json(res, 200, { ok: true, quiz: quizConsoleState() });
    }

    if (op === 'end') {
      const hadScores = beam.quiz.active || Object.keys(beam.quiz.answers).length > 0;
      beam.quiz.active = false;
      beam.quiz.phase = 'idle';
      beam.quiz.index = -1;
      if (hadScores) saveQuizResults();
      pushQuiz();
      return json(res, 200, { ok: true, quiz: quizConsoleState() });
    }

    return json(res, 400, { ok: false, error: 'Unknown quiz action.' });
  }

  if (route === '/api/quiz/answer' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').slice(0, 64);
    const entry = CLIENTS.get(id);
    if (!id || !entry) return json(res, 400, { ok: false, error: 'Join the show first.' });
    if (!beam.quiz.active || beam.quiz.phase !== 'question') {
      return json(res, 409, { ok: false, error: 'Answers are closed.' });
    }
    const q = currentQuestion();
    if (!q || String(body.questionId || '') !== q.id) {
      return json(res, 409, { ok: false, error: 'That question is over.' });
    }
    const option = Number(body.option);
    if (!Number.isInteger(option) || option < 0 || option >= q.options.length) {
      return json(res, 400, { ok: false, error: 'Choose one of the answers.' });
    }
    const answers = beam.quiz.answers[q.id] || (beam.quiz.answers[q.id] = {});
    if (Number.isInteger(answers[id])) {
      return json(res, 200, { ok: true, option: answers[id], locked: true, already: true });
    }
    answers[id] = option;
    toConsoles('quiz', quizConsoleState());
    sendToPhone(entry, { action: 'quiz', quiz: phoneQuizState(entry) });
    return json(res, 200, { ok: true, option, locked: true, already: false });
  }

  if (route === '/api/lock' && req.method === 'POST') {
    const body = await readBody(req);
    const pin = String(body.pin ?? '').trim();
    if (!pin) {
      if (hostAuth.hash) await setHostPin('');
      return json(res, 200, { ok: true, locked: false });
    }
    if (!/^\d{4,8}$/.test(pin)) return json(res, 400, { ok: false, error: 'Use 4 to 8 digits for the PIN' });
    await setHostPin(pin);
    if (!isApp(req)) grantHost(res);
    return json(res, 200, { ok: true, locked: true });
  }

      if (route === '/api/color' && req.method === 'POST') {
      const body = await readBody(req);
      settings.color = COLORS.includes(body.color) ? body.color : 'white';
      saveState();
      for (const entry of CLIENTS.values()) {
        if (entry.res) sseSend(entry.res, 'command', { action: 'color', color: settings.color });
      }
      return json(res, 200, { ok: true, color: settings.color });
    }

    if (route === '/api/lightmode' && req.method === 'POST') {
      const body = await readBody(req);
      settings.lightMode = body.mode === 'screen' ? 'screen' : 'auto';
      saveState();
      for (const entry of CLIENTS.values()) {
        if (entry.res) sseSend(entry.res, 'command', { action: 'lightMode', mode: settings.lightMode });
      }
      return json(res, 200, { ok: true, mode: settings.lightMode });
    }

  if (route === '/api/stop' && req.method === 'POST') {
    for (const entry of CLIENTS.values()) {
      if (entry.res) sseSend(entry.res, 'command', { action: 'stopBeats' });
    }
    return json(res, 200, { ok: true });
  }

  // Which phones are on air or next. Kept, so a phone that reconnects is told again.
  if (route === '/api/tally' && req.method === 'POST') {
    const body = await readBody(req);
    const before = new Map([...CLIENTS.keys()].map((id) => [id, tallyFor(id)]));
    for (const key of ['program', 'preview']) tally[key] = new Set((Array.isArray(body[key]) ? body[key] : []).map(String).slice(0, 32));
    for (const [id, entry] of CLIENTS) if (tallyFor(id) !== before.get(id)) sendToPhone(entry, { action: tallyFor(id) });
    return json(res, 200, { ok: true });
  }

  if (route === '/api/command' && req.method === 'POST') {
    const body = await readBody(req);
    const action = String(body.action || '');
    // While Screen Display takes the video, a dashboard must not ask phones to send it again: that drops the picture on air.
    if (action === 'reoffer' && VIDEO_TAKERS.size && !isApp(req)) return json(res, 200, { ok: true });
    if (body.id) {
      const entry = CLIENTS.get(body.id);
      if (entry?.res) sseSend(entry.res, 'command', { action });
    } else {
      for (const entry of CLIENTS.values()) {
        if (entry.res) sseSend(entry.res, 'command', { action });
      }
    }
    return json(res, 200, { ok: true });
  }

  if (route === '/api/reset' && req.method === 'POST') {
    for (const entry of CLIENTS.values()) {
      if (entry.res) sseSend(entry.res, 'command', { action: 'reset' });
    }
    CLIENTS.clear();
    toConsoles('state', []);
    if (beam.mode === 'teams') toConsoles('teams', teamsState());
    if (beam.mode === 'quiz') toConsoles('quiz', quizConsoleState());
    return json(res, 200, { ok: true });
  }

  // --- static ---
  const rel = route.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }
  return serveFile(res, filePath);
}

// Keep the phone event streams alive through phone and network idle timers.
setInterval(() => {
  for (const entry of CLIENTS.values()) if (entry.res) sseSend(entry.res, 'ping', { t: Date.now() });
  for (const res of CONSOLES) sseSend(res, 'ping', { t: Date.now() });
}, 15000).unref();

// Forget phones that went away more than two hours ago, so the list stays small
// after a long night with many people joining and leaving.
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  let changed = false;
  for (const [id, entry] of CLIENTS) {
    if (!entry.res && entry.seen < cutoff) {
      CLIENTS.delete(id);
      changed = true;
    }
  }
  if (changed) queueState();
}, 5 * 60 * 1000).unref();

// ---------- phone certificate ----------
// The laptop address can change, for example when it joins another Wi-Fi.
// Phones must see a certificate for the current address or they cannot open
// the show page. Keep the local authority the same when it exists, so phones
// that already installed it keep working. Only the server certificate and key
// are replaced.

function scriptFile(name) {
  const p = path.join(HERE, name);
  return p.includes(`app.asar${path.sep}`) ? p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`) : p;
}

function certCoversAddress(certFile, ip) {
  try {
    const cert = new X509Certificate(readFileSync(certFile));
    if (new Date(cert.validTo).getTime() <= Date.now() + 24 * 60 * 60 * 1000) return false;
    return Boolean(cert.checkIP(ip)) && Boolean(cert.checkIP('127.0.0.1')) && Boolean(cert.checkHost('localhost'));
  } catch {
    return false;
  }
}

function ensureLeafCert() {
  if (PUBLIC_HTTPS) return;
  const certFile = path.join(CERT_DIR, 'server.crt');
  const keyFile = path.join(CERT_DIR, 'server.key');
  if (!existsSync(certFile) || !existsSync(keyFile)) return;
  if (certCoversAddress(certFile, LAN_IP)) return;

  const caCert = path.join(CERT_DIR, 'rootCA.pem');
  const caKey = path.join(CERT_DIR, 'rootCA.key');
  if (!existsSync(caCert) || !existsSync(caKey)) {
    // No authority key to sign with: make a full new local authority.
    const script = scriptFile('make-cert.sh');
    if (existsSync(script)) {
      const out = spawnSync('bash', [script, LAN_IP], {
        env: { ...process.env, CERT_DIR },
        encoding: 'utf8',
      });
      if (out.status === 0) {
        console.log(`\n  Made new phone certificates for ${LAN_IP} with a new local authority.`);
        console.log('  Install the new ca.crt on every phone again.\n');
        return;
      }
      console.error(`\n  Could not make phone certificates for ${LAN_IP}: ${out.stderr || 'make-cert.sh failed'}\n`);
      return;
    }
    console.error(`\n  The phone certificate does not cover ${LAN_IP}. Run make-cert.sh, then install the new ca.crt on the phones.\n`);
    return;
  }

  const tmp = (name) => path.join(CERT_DIR, `.renew-${process.pid}-${name}`);
  const cnf = tmp('leaf.cnf');
  const ext = tmp('leaf-ext.cnf');
  const csr = tmp('server.csr');
  const newKey = tmp('server.key');
  const newCert = tmp('server.crt');
  try {
    writeFileSync(cnf, `[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = ${LAN_IP}\nO = Lifepoint Beam Local Test\n`);
    writeFileSync(
      ext,
      '[v3_leaf]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature,keyEncipherment\nextendedKeyUsage = serverAuth\n' +
        `subjectAltName = IP:${LAN_IP},IP:127.0.0.1,DNS:localhost\n`,
    );
    const req = spawnSync(
      'openssl',
      ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', newKey, '-out', csr, '-config', cnf],
      { encoding: 'utf8' },
    );
    if (req.status !== 0) throw new Error(req.stderr || 'openssl req failed');
    const sign = spawnSync(
      'openssl',
      ['x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', caKey, '-CAserial', path.join(CERT_DIR, 'rootCA.srl'),
        '-CAcreateserial', '-out', newCert, '-days', '397', '-sha256', '-extfile', ext, '-extensions', 'v3_leaf'],
      { encoding: 'utf8' },
    );
    if (sign.status !== 0) throw new Error(sign.stderr || 'openssl x509 failed');
    renameSync(newCert, certFile);
    renameSync(newKey, keyFile);
    try {
      writeFileSync(path.join(CERT_DIR, 'leaf.cnf'), readFileSync(cnf));
      writeFileSync(path.join(CERT_DIR, 'leaf-ext.cnf'), readFileSync(ext));
      if (!existsSync(path.join(CERT_DIR, 'ca.crt'))) copyFileSync(caCert, path.join(CERT_DIR, 'ca.crt'));
    } catch {
      /* the certificate works even if a helper file cannot be copied */
    }
    console.log(`\n  Made a new phone certificate for ${LAN_IP}. The local authority is unchanged.`);
    console.log('  Phones that already installed the certificate do not need to install it again.\n');
  } catch (err) {
    console.error(`\n  Could not make a new phone certificate for ${LAN_IP}: ${err.message}\n`);
  } finally {
    for (const f of [cnf, ext, csr, newKey, newCert]) {
      try { unlinkSync(f); } catch { /* already gone */ }
    }
  }
}

// ---------- start ----------

if (PUBLIC_HTTPS) {
  if (!existsSync(CERT_FILE) || !existsSync(KEY_FILE)) {
    console.error(`\n  Public-domain HTTPS is on for ${PUBLIC_DOMAIN}, but the public certificate or key is missing.`);
    console.error(`  Put the public certificate chain in:\n    ${CERT_FILE}`);
    console.error(`  and its private key in:\n    ${KEY_FILE}`);
    console.error(`  Set the domain in ${path.join(CERT_DIR, PUBLIC_DOMAIN_FILE)} or BEAM_PUBLIC_DOMAIN.`);
    console.error('  Local certificate creation is off in this mode. Do not run make-cert.sh.\n');
    process.exit(1);
  }
  const certPem = await readFile(CERT_FILE);
  const keyPem = await readFile(KEY_FILE);
  const failPublicCert = (error) => {
    console.error(`\n  Public-domain HTTPS for ${PUBLIC_DOMAIN} cannot start: ${error}`);
    console.error(`  Check ${CERT_FILE} and ${KEY_FILE}.`);
    console.error('  The files were not changed. Local certificate renewal is off in this mode.\n');
    process.exit(1);
  };
  const checked = verifyPublicCert({ cert: certPem, key: keyPem, domain: PUBLIC_DOMAIN });
  if (!checked.ok) failPublicCert(checked.error);
  const trusted = await verifyPublicTrust({ cert: certPem, key: keyPem, domain: PUBLIC_DOMAIN });
  if (!trusted.ok) failPublicCert(trusted.error);
  const daysLeft = (checked.validTo - Date.now()) / (24 * 60 * 60 * 1000);
  if (daysLeft <= 7) {
    console.warn(`\n  Warning: the public certificate for ${PUBLIC_DOMAIN} expires in ${Math.max(1, Math.ceil(daysLeft))} day(s). Renew it before the show.\n`);
  }
} else {
  if (!existsSync(CERT_FILE) || !existsSync(KEY_FILE)) {
    console.error('\nNo certificate found. Run this first:\n\n  bash make-cert.sh\n');
    process.exit(1);
  }
  ensureLeafCert();
}
const tls = { cert: await readFile(CERT_FILE), key: await readFile(KEY_FILE) };

const httpServer = createHttpServer((req, res) => {
  handle(req, res, 'http').catch((err) => {
    json(res, 500, { error: String(err?.message || err) });
  });
});

const httpsServer = createHttpsServer(tls, (req, res) => {
  handle(req, res, 'https').catch((err) => {
    json(res, 500, { error: String(err?.message || err) });
  });
});

// A server that cannot listen (for example, the port is in use) must stop, so
// the desktop app can report it or try again. Without this listener the error
// would be caught as an uncaught error and the server would stay alive but dead.
for (const srv of [httpServer, httpsServer]) {
  srv.on('error', (err) => {
    console.error(`\n  Server error: ${err?.message || err}\n`);
    process.exit(1);
  });
}

httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`\n  Lifepoint Beam\n`);
  console.log(`  Console (laptop):   http://${LAN_IP}:${HTTP_PORT}/console`);
  if (PUBLIC_HTTPS) {
    console.log(`  Phone page:         ${PUBLIC_JOIN_URL}`);
    console.log(`  Public certificate: ${PUBLIC_DOMAIN} (no phone certificate install needed)\n`);
  } else {
    console.log(`  Certificate page:   http://${LAN_IP}:${HTTP_PORT}/install`);
    console.log(`  Phone page:         ${joinUrl()}\n`);
  }
});

httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
  console.log(`  Phone page is live on https port ${HTTPS_PORT}.\n`);
});

// The laptop can join another Wi-Fi while Beam is open. Then the join code and the
// phone certificate must use the new address. The current address stays for as long
// as the laptop has it, so plugging in a second network changes nothing.
function followNetwork() {
  readLocalAddrs();
  if (process.env.HOST_IP || LOCAL_ADDRS.has(LAN_IP) && LAN_IP !== '127.0.0.1') return;
  const next = pickIp();
  if (next === LAN_IP || next === '127.0.0.1') return; // offline: wait for a network
  LAN_IP = next;
  if (!PUBLIC_HTTPS) {
    ensureLeafCert();
    httpsServer.setSecureContext({ cert: readFileSync(CERT_FILE), key: readFileSync(KEY_FILE) });
  }
  console.log(`\n  The laptop address is now ${LAN_IP}. Phones join at ${setupUrl()}\n`);
  toConsoles('network', { lanIp: LAN_IP, joinUrl: joinUrl(), setupUrl: setupUrl() });
}
setInterval(() => {
  try { followNetwork(); } catch (err) { logProcessError('Network check failed', err); }
}, 3000).unref();

// The NDI socket changes the feed, so it needs the same host cookie as the HTTP
// controls whenever a PIN is set.
const ndiWss = new WebSocketServer({ noServer: true });
ndiWss.on('connection', handleNdiSocket);
for (const server of [httpServer, httpsServer]) {
  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      /* bad address */
    }
    if (pathname !== '/ndi') {
      socket.destroy();
      return;
    }
    if (!isHost(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    ndiWss.handleUpgrade(req, socket, head, (ws) => ndiWss.emit('connection', ws, req));
  });
}

// Look for the NDI and Syphon libraries now, so the dashboard can say if they are missing.
loadNdi().then((grandi) => {
  console.log(grandi ? '  NDI is ready.' : `  NDI is not available: ${ndi.error}`);
});
loadSyphon();
console.log(syphon.available ? '  Syphon is ready.\n' : `  Syphon is not available: ${syphon.error}\n`);

// A Syphon server stops when no new pictures arrive for 5 seconds, like NDI.
setInterval(() => {
  if (syphon.on && syphon.lastFrameAt && Date.now() - syphon.lastFrameAt > 5000) stopSyphon();
}, 1000).unref();

// ---------- clean stop ----------
// On SIGTERM or SIGINT, stop the outputs, close open streams, and stop the
// servers. A stream that will not close ends the process after a short wait.
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  Lifepoint Beam is stopping (${signal}).`);
  if (beam.quiz.active || Object.keys(beam.quiz.answers).length > 0) saveQuizResults();
  saveState();
  const forceExit = setTimeout(() => process.exit(0), 2000);
  forceExit.unref?.();
  try { stopNdi(); } catch (err) { logProcessError('NDI stop failed', err); }
  try { stopSyphon(); } catch (err) { logProcessError('Syphon stop failed', err); }
  try { closeNdiSockets(); } catch { /* already gone */ }
  clearTimeout(ndiStopTimer);
  clearTimeout(stateTimer);
  for (const client of ndiWss.clients) {
    try { client.terminate(); } catch { /* already gone */ }
  }
  try { ndiWss.close(); } catch { /* already gone */ }
  for (const res of CONSOLES) {
    try { res.end(); } catch { /* already gone */ }
  }
  CONSOLES.clear();
  for (const entry of CLIENTS.values()) {
    const res = entry.res;
    entry.res = null;
    try { res?.end(); } catch { /* already gone */ }
  }
  for (const srv of [httpServer, httpsServer]) {
    try { srv.close(); } catch { /* already closed */ }
    try { srv.closeAllConnections?.(); } catch { /* already closed */ }
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// The desktop app holds our stdin open. If it is force-quit, stdin ends: stop too, so
// the next start does not find an old server on the port.
if (process.env.BEAM_STOP_WITH_PARENT) {
  for (const out of [process.stdout, process.stderr]) out.on('error', () => {}); // nobody reads the log now
  process.stdin.on('end', () => shutdown('app closed')).resume();
}
