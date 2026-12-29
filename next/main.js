// Screen Display 2.0: one window.
const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, powerSaveBlocker, protocol, screen, session, shell } = require('electron');
const { Readable } = require('stream');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const qrcode = require('qrcode-generator');
const remote = require('../remote-server');
const { createOutputs, NDI_SIZES } = require('./outputs');
const switcher = require('./switcher');
const { createBeam } = require('./beam');
const cert = require('./cert');
const { autoUpdater } = require('electron-updater');
const { setupUpdater } = require('../beam/electron/updater.cjs');
const { checkLocalNetwork, SETTINGS_URL } = require('../beam/electron/local-network.cjs');

const ALLOWED = new Set(['media', 'midi', 'midiSysex', 'fullscreen']);

app.setName(store.APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('com.screendisplay.app'); // as 1.x, so shortcuts keep their icon
// Video files play with their sound without a click, and reach the canvas without tainting it.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
protocol.registerSchemesAsPrivileged([{ scheme: 'sdmedia', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);
// The packaged app keeps the 1.x folder so settings carry over. Run from source, it must not touch them.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), app.isPackaged ? 'screen-display' : 'screen-display-next-dev'));
}
if (!app.requestSingleInstanceLock()) app.exit(0);

let win = null, state = null;
const stateFile = () => path.join(app.getPath('userData'), 'show.json');
// Sliders and color pickers change many times a second, so writes are collected.
let saveTimer = null;
const flush = () => { clearTimeout(saveTimer); if (saveTimer) store.save(stateFile(), state); saveTimer = null; };
const later = changes => { state = { ...state, ...changes }; clearTimeout(saveTimer); saveTimer = setTimeout(flush, 300); };
const commit = changes => { later(changes); flush(); return view(); };
// The window gets the profile and a summary; the PIN and the rest stay here.
const view = () => ({ appName: store.APP_NAME, profile: state.profile, imported: Object.keys(state.canvas).length, override: state.override, live: state.live, setup: state.setup, sound: state.sound });

// 1.x kept Canvas settings in localStorage. Every file:// page shares it, so a blank one can read it.
// The keys are copied, not moved: going back to 1.x keeps working.
async function importV1() {
  const reader = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    await reader.loadFile(path.join(__dirname, 'import.html'));
    const storage = await reader.webContents.executeJavaScript('({ ...localStorage })');
    let launcher;
    try { launcher = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'launcher.json'), 'utf8')); } catch { /* 1.x writes it only after a change */ }
    commit({ ...store.fromV1(storage, launcher), imported: true });
  } finally {
    reader.destroy();
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromWindow(event)) throw new Error('Not allowed');
    return fn(...args);
  });
}

handle('state', () => view());

let outputs = null;
const toWindow = (channel, ...a) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...a); };
const outputState = () => ({ ...outputs.status(), ndiSize: state.ndiSize });
const mediaDir = () => path.join(app.getPath('userData'), 'media');
let take = { n: 0, ms: 0 }, fadeEnds = 0, fadeFrom = '';
const mixerConfig = () => ({
  show: state.show, take, override: state.override, logo: state.override === 'logo' ? state.profile.logo : '', countdowns: state.countdowns, sound: state.sound, name: `${state.profile.outputName} Program`, ndiSize: state.ndiSize, mediaDir: mediaDir(),
  area: { frac: state.canvas.areaWidth ?? 1, side: state.canvas.areaSide ?? 'left' },
  beam: beam.running && {
    phonesView, qrImage: beam.qrImage,
    qr: { mode: state.beam.mode, qrSize: state.beam.size, qrCorner: state.beam.corner, qrCaption: state.beam.caption, qrShowUrl: state.beam.showUrl, info: { setupUrl: beam.setupUrl } },
    stage: { appMode: beam.mode, teams: beam.teams, quiz: beam.quiz },
  },
});

// ---------- Beam: the phones ----------
// What the server last said, for the window and the mixer.
const beam = { running: false, error: '', info: null, devices: [], mode: 'show', teams: null, quiz: null, setupUrl: '', qrImage: '', video: false };
let phonesView = false, sentTally = '';
const beamView = () => ({ ...beam, qr: state.beam, port: server.httpPort, cert: cert.status(server.certDir) });
const beamChanged = () => toWindow('beam:changed', beamView());
const qrOf = text => { const code = qrcode(0, 'M'); code.addData(String(text || '')); code.make(); return code.createDataURL(8, 16); };
const sendPhones = () => outputs?.beam({ devices: beam.devices, video: beam.video });

// Tells the phones which of them are on air or next, only when that changes.
function sendTally(force) {
  if (!beam.running) return;
  const next = switcher.tally(state.show, Date.now() < fadeEnds ? fadeFrom : state.show.program, routed());
  const key = JSON.stringify(next);
  if (key === sentTally && !force) return;
  sentTally = key;
  server.post('tally', next);
}

// The outputs that are on, as what each shows.
const routed = () => { const on = outputs.status(); return ['display', 'ndi'].filter(k => on[k]).map(k => state.show.routes[k]); };
const airNow = () => switcher.onAir(state.show, Date.now() < fadeEnds ? fadeFrom : state.show.program, routed());

// A countdown starts when it goes on air. Its end is kept, so a crash does not start it again.
let aired = null;
function countdowns() {
  const now = airNow(), next = { ...state.countdowns };
  for (const s of state.show.sources) {
    if (s.type !== 'timer' || s.mode !== 'countdown') delete next[s.id];
    else if (now.has(s.id) && ((aired && !aired.has(s.id)) || !next[s.id])) next[s.id] = Date.now() + s.seconds * 1000;
  }
  aired = now;
  if (JSON.stringify(next) !== JSON.stringify(state.countdowns)) later({ countdowns: next });
}

function joinAddress(url) { beam.setupUrl = url; beam.qrImage = qrOf(url); }

function onBeamEvent(name, data) {
  if (name === 'up') {
    Object.assign(beam, { running: true, error: '', info: data, mode: data.mode || 'show', video: data.settings?.video === 'on' });
    joinAddress(data.setupUrl);
    sendTally(true);
    loadQuiz();
    outputs.push();
  } else if (name === 'down') {
    Object.assign(beam, { running: false, error: data.error || '', info: null, devices: [], teams: null, quiz: null });
    sendPhones();
    outputs?.push();
  } else if (name === 'offer') return outputs.beam({ offer: data });
  else if (name === 'state') { beam.devices = data; sendPhones(); }
  else if (name === 'mode') { beam.mode = data.mode; outputs.push(); }
  else if (name === 'teams') { beam.teams = data; outputs.push(); }
  else if (name === 'quiz') { beam.quiz = data; keepQuiz(); loadQuiz(); outputs.push(); }
  else if (name === 'network') { Object.assign(beam.info || {}, data); joinAddress(data.setupUrl); outputs.push(); }
  else return;
  beamChanged();
}
const server = createBeam({ userData: app.getPath('userData'), brand: () => state.profile.name, onEvent: onBeamEvent });

function onMixerBeam(m) {
  if (m?.answer) server.post('signal', { kind: 'answer', ...m.answer });
  else if (m?.reoffer) server.post('command', { id: m.reoffer, action: 'reoffer' });
}

async function beamOn(on) {
  commit({ beam: store.cleanBeam({ ...state.beam, on }) });
  if (!on) await server.stop();
  else await server.start().catch(e => { beam.error = e.message; });
  beamChanged();
  return beamView();
}

// Settings that change what phones do are remembered here too, so the window and the mixer agree.
async function beamRequest(route, body) {
  const reply = await server.request(route, body);
  if (reply.ok && beam.info) {
    if (route === 'video') { beam.video = reply.video === 'on' || body.video === 'on'; beam.info.settings.video = body.video; sendPhones(); }
    else if (route === 'quality') beam.info.settings.quality = body.quality;
    else if (route === 'pattern') beam.info.settings.pattern = body.pattern;
    else if (route === 'color') beam.info.settings.color = body.color;
    else if (route === 'lightmode') beam.info.settings.lightMode = body.mode;
    else if (route === 'lock') beam.info.locked = true;
    if (route === 'quiz' && body.op === 'save') state.quizPending = false;
    if (reply.teams) beam.teams = reply.teams;
    if (reply.quiz) { beam.quiz = reply.quiz; keepQuiz(); }
    if (route === 'mode') beam.mode = reply.mode;
    outputs.push();
    beamChanged();
  }
  return reply;
}

// A certificate for the organization's own domain: two files, then the server starts again.
async function beamDomain(domain, remove) {
  // Beam and the drawing remote both use the certificate, so both start again.
  const apply = async () => {
    if (state.beam.on) { await server.stop(); await server.start().then(() => { beam.error = ''; }, e => { beam.error = e.message; }); }
    beamChanged();
    toWindow('cert:changed');
  };
  if (remove) {
    const reply = cert.remove(server.certDir);
    await apply();
    return reply;
  }
  if (!domain) return { ok: false, error: 'Enter the domain name first, for example show.example.com.' };
  const pick = async title => {
    const r = await dialog.showOpenDialog(win, { title, message: title, filters: [{ name: 'PEM', extensions: ['pem', 'crt', 'cer', 'key', 'txt'] }] });
    if (r.canceled) return null;
    if (fs.statSync(r.filePaths[0]).size > 200_000) throw new Error('That file is too large to be a certificate.');
    return fs.readFileSync(r.filePaths[0], 'utf8');
  };
  const chain = await pick('Choose the certificate chain file');
  const key = chain === null ? null : await pick('Choose the private key file');
  if (key === null) return { ok: false, error: '' };
  const reply = await cert.save(server.certDir, String(domain), chain, key);
  if (reply.ok) await apply();
  return reply;
}

// One operator action. Scene numbers (keys and MIDI) are turned into references here.
function act(a) {
  if (!a || typeof a !== 'object') return state.show;
  if (a.t === 'scene' && a.n) a = { t: 'preview', ref: state.show.scenes[a.n - 1]?.id };
  // pictures are added by source:image only, which copies the file in
  if (a.t === 'addSource' && ['image', 'video'].includes(a.source?.type)) return state.show;
  let next = null;
  if (a.t === 'go' || a.t === 'back' || a.t === 'jump') {
    // One press, one step, also in the middle of a fade.
    const step = switcher.cueStep(state.show, a);
    if (!step) return state.show;
    fadeFrom = state.show.program;
    take = { n: take.n + 1, ms: step.ms };
    fadeEnds = step.ms ? Date.now() + step.ms : 0;
    next = step.show;
  } else if (a.t === 'cut' || a.t === 'fade') {
    const fading = Date.now() < fadeEnds;
    if (fading && a.t === 'fade') return state.show;
    const ms = a.t === 'fade' ? state.show.fadeMs : 0;
    fadeFrom = state.show.program;
    take = { n: take.n + 1, ms };
    fadeEnds = ms ? Date.now() + ms : 0;
    // Cut during a fade finishes it. Preview and Program already swapped when it began.
    if (fading) { outputs.push(); sendTally(); return state.show; }
  }
  // saved a moment later, so dragging a color does not write to disk at every step
  later({ show: switcher.cleanShow(next || switcher.act(state.show, a)) });
  // a countdown that was edited starts again, at once if it is on air
  if (a.t === 'source' && (a.source?.seconds || a.source?.mode)) { const { [a.source.id]: _, ...rest } = state.countdowns; state.countdowns = rest; }
  changed();
  if (fadeEnds) setTimeout(() => { countdowns(); sendTally(); }, fadeEnds - Date.now() + 50);
  return state.show;
}
function changed() {
  countdowns();
  outputs.push();
  toWindow('switcher:changed', state.show);
  sendTally();
}

// ---------- saved shows: a library in the settings folder ----------
const showDir = () => path.join(app.getPath('userData'), 'shows');
const showPath = showId => path.join(showDir(), `${showId}.json`);
function savedQuiz() {
  return state.quiz || [];
}
// Beam's questions are this show's, unless the show's own are still on their way to it.
function keepQuiz() {
  if (state.quizPending || !beam.quiz?.questions) return;
  const questions = beam.quiz.questions.map(({ text, options, correct }) => ({ text, options, correct }));
  if (JSON.stringify(questions) !== JSON.stringify(state.quiz)) commit({ quiz: questions });
}
function saveShow() {
  if (!state.showId) later({ showId: switcher.newId() });
  fs.mkdirSync(showDir(), { recursive: true });
  const file = showPath(state.showId), data = store.showFile(state.show, savedQuiz());
  fs.writeFileSync(file + '.tmp', data);
  fs.renameSync(file + '.tmp', file);
  flush();
}
function listShows() {
  let files = [];
  try { files = fs.readdirSync(showDir()).filter(f => /^[a-z0-9]{1,16}\.json$/i.test(f)); } catch { /* none saved yet */ }
  return { current: state.showId, shows: files.map(f => { try { return { id: f.slice(0, -5), name: store.readShowFile(fs.readFileSync(path.join(showDir(), f), 'utf8')).show.name }; } catch { return null; } }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name)) };
}
// Saved first, so nothing is lost by opening another.
function useShow(showId, show, quiz) {
  commit({ show, showId, quiz: quiz || [], quizPending: true, countdowns: {} });
  take = { n: take.n + 1, ms: 0 }; fadeEnds = 0; aired = null;
  changed();
  loadQuiz();
  return listShows();
}
// Questions wait until Beam is up and no quiz is running. An empty list clears Beam's.
// One at a time, so an earlier show's questions can never land after a later show's.
let loadingQuiz = false;
async function loadQuiz() {
  if (loadingQuiz) return;
  loadingQuiz = true;
  try {
    while (state.quizPending && beam.running && !beam.quiz?.active) {
      const questions = state.quiz;
      const reply = await server.request('quiz', { op: 'save', questions: questions || [] });
      if (!reply.ok) break;
      if (state.quiz !== questions) continue; // another show was opened meanwhile
      if (reply.quiz) beam.quiz = reply.quiz;
      commit({ quizPending: false });
      outputs.push();
      beamChanged();
    }
  } finally {
    loadingQuiz = false;
  }
}
handle('beam:state', () => beamView());
handle('beam:on', on => beamOn(!!on));
handle('beam:request', (route, body) => beamRequest(String(route), body));
handle('beam:set', changes => { commit({ beam: store.cleanBeam({ ...state.beam, ...changes, on: state.beam.on }) }); outputs.push(); beamChanged(); return beamView(); });
handle('beam:view', on => { phonesView = !!on; outputs.push(); });
handle('beam:domain', domain => beamDomain(String(domain || ''), false));
handle('beam:domain-remove', () => beamDomain('', true));
handle('beam:local-network', () => checkLocalNetwork({ platform: process.platform, packaged: app.isPackaged }));
handle('beam:network-settings', () => shell.openExternal(SETTINGS_URL));

// the window learns whether a PIN is set, never the PIN
handle('notices', () => ['EULA.txt', 'NOTICES.txt', 'LICENSES-bundled.txt'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n'));
handle('canvas:settings', () => { const { remotePin, ...rest } = state.canvas; return { ...rest, pinSet: !!remotePin }; });
handle('canvas:set', (key, value) => {
  later({ canvas: store.cleanCanvas({ ...state.canvas, [key]: value }) });
  if (key === 'areaWidth' || key === 'areaSide') outputs.push();
});
handle('switcher:state', () => state.show);
handle('switcher:act', a => act(a));
handle('source:image', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'PNG or JPEG', extensions: ['png', 'jpg', 'jpeg'] }] });
  if (r.canceled) return state.show;
  const from = r.filePaths[0];
  if (fs.statSync(from).size > 20_000_000) throw new Error('The picture must be smaller than 20 MB.');
  const file = `${switcher.newId()}.${/\.png$/i.test(from) ? 'png' : 'jpg'}`;
  fs.mkdirSync(mediaDir(), { recursive: true });
  fs.copyFileSync(from, path.join(mediaDir(), file));
  const source = { type: 'image', name: path.parse(from).name.slice(0, 60), file };
  commit({ show: switcher.cleanShow(switcher.act(state.show, { t: 'addSource', source })) });
  changed();
  return state.show;
});
handle('source:video', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Video', extensions: ['mp4', 'm4v', 'mov', 'webm'] }] });
  if (r.canceled) return state.show;
  const from = r.filePaths[0];
  const file = `${switcher.newId()}${path.extname(from).toLowerCase()}`;
  fs.mkdirSync(mediaDir(), { recursive: true });
  await fs.promises.copyFile(from, path.join(mediaDir(), file)); // not the sync one: a large video would freeze the app
  const source = { type: 'video', name: path.parse(from).name.slice(0, 60), file };
  commit({ show: switcher.cleanShow(switcher.act(state.show, { t: 'addSource', source })) });
  changed();
  return state.show;
});

// A video file, with byte ranges so it can loop and seek. Only files in the media folder.
function media(request) {
  const file = new URL(request.url).pathname.slice(1);
  if (!/^[a-z0-9]{1,16}\.(mp4|m4v|mov|webm)$/i.test(file)) return new Response(null, { status: 404 });
  const full = path.join(mediaDir(), file);
  let size;
  try { size = fs.statSync(full).size; } catch { return new Response(null, { status: 404 }); }
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  const start = m?.[1] ? +m[1] : m?.[2] ? Math.max(0, size - +m[2]) : 0;
  const end = m?.[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  const headers = { 'Content-Type': /webm$/i.test(file) ? 'video/webm' : 'video/mp4', 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' };
  if (m) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(Readable.toWeb(fs.createReadStream(full, { start, end })), { status: m ? 206 : 200, headers });
}

// Full screen for drawing. Simple full screen on macOS: no green button or swipe leads out of it.
let drawFull = false;
function setDrawFull(on) {
  if (on === drawFull) return;
  if (process.platform === 'darwin') {
    if (on && win.isFullScreen()) return; // already covers the screen
    win.setSimpleFullScreen(on);
  } else win.setFullScreen(on);
  drawFull = on;
}
handle('draw:full', on => setDrawFull(!!on));
handle('panic', what => { const override = store.cleanRun({ override: what }).override; commit({ override: state.override === override ? '' : override }); outputs.push(); toWindow('view:changed', view()); return view(); });
handle('run:set', changes => {
  const next = store.cleanRun({ ...state, ...changes });
  commit({ sound: next.sound, live: next.live, setup: next.setup });
  outputs.push();
  return view();
});
handle('shows:list', () => listShows());
handle('shows:save', name => {
  // a new name makes a copy under that name
  if (typeof name === 'string' && name.trim() && name.trim() !== state.show.name) {
    const quiz = savedQuiz();
    commit({ show: switcher.cleanShow({ ...state.show, name: name.trim() }), showId: switcher.newId(), quiz });
    toWindow('switcher:changed', state.show);
  }
  saveShow();
  return listShows();
});
handle('shows:new', () => { saveShow(); return useShow(switcher.newId(), switcher.cleanShow(null), []); });
handle('shows:open', showId => {
  if (!/^[a-z0-9]{1,16}$/i.test(showId) || showId === state.showId) return listShows();
  const next = store.readShowFile(fs.readFileSync(showPath(showId), 'utf8'));
  saveShow();
  return useShow(showId, next.show, next.quiz);
});
// Asking for this list is what makes macOS ask for screen recording, so it runs only on request.
handle('screens', async () => (await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }))
  .filter(s => !s.name.startsWith('Screen Display')).map(s => ({ id: s.id, name: s.name })));
handle('outputs:state', () => outputState());
handle('outputs:set', (kind, value) => {
  if (kind === 'ndiSize' && NDI_SIZES[value]) { commit({ ndiSize: value }); outputs.push(); }
  else if (['display', 'ndi'].includes(kind)) outputs.set(kind, value);
  countdowns();
  outputs.push();
  sendTally();
  return outputState();
});
// The window can still be talking while it closes.
const fromWindow = event => !!win && !win.isDestroyed() && event.senderFrame === win.webContents.mainFrame;
ipcMain.on('canvas:msg', (e, m) => { if (fromWindow(e) && m && typeof m === 'object') outputs.ink(m); });
ipcMain.on('monitor:signal', (e, m) => { if (fromWindow(e) && m && typeof m === 'object') outputs.signal(m); });
for (const channel of ['mixer:ready', 'mixer:signal', 'mixer:ndi-sources', 'mixer:status', 'mixer:beam']) ipcMain.on(channel, (e, p) => outputs.fromMixer(e.sender, channel, p));

let remoteOpts = null; // set while the remote is on
const phonePage = () => store.remotePage(fs.readFileSync(path.join(__dirname, '..', 'remote.html'), 'utf8'), state.profile.name);
const startRemote = () => {
  const secure = cert.load(server.certDir);
  return remote.start({ port: remoteOpts.port, pin: state.canvas.remotePin }, phonePage(), secure.cert ? secure : null)
    .then(r => ({ ...r, secure: !!secure.cert }));
};
handle('remote:start', opts => { remoteOpts = { port: opts?.port }; return startRemote(); });
handle('remote:stop', () => { remoteOpts = null; return remote.stop(); });
handle('remote:qr', text => {
  const qr = qrcode(0, 'M');
  qr.addData(String(text || ''));
  qr.make();
  return qr.createDataURL(4, 8);
});
function renamed(changes) {
  const before = state.profile.outputName, organization = state.profile.name;
  const next = commit(changes);
  if (state.profile.name !== organization && remoteOpts) startRemote(); // same port: only the page changes
  if (state.profile.outputName !== before) outputs.push();
  if (state.profile.name !== organization && beam.running) server.restart().catch(e => { beam.error = e.message; beamChanged(); }); // the phone pages carry the name
  return next;
}
handle('profile:save', profile => renamed({ profile: store.cleanProfile(profile) }));
handle('profile:logo', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'PNG or JPEG', extensions: ['png', 'jpg', 'jpeg'] }] });
  if (r.canceled) return view();
  const file = r.filePaths[0];
  const data = fs.readFileSync(file);
  const url = `data:image/${/\.png$/i.test(file) ? 'png' : 'jpeg'};base64,${data.toString('base64')}`;
  if (url.length > store.MAX_LOGO) throw new Error('The logo must be smaller than 1 MB.');
  return commit({ profile: store.cleanProfile({ ...state.profile, logo: url }) });
});
handle('profile:export', async () => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'organization-profile.json' });
  if (!r.canceled) fs.writeFileSync(r.filePath, store.exportProfile(state.profile));
  return view();
});
handle('profile:import', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Profile', extensions: ['json'] }] });
  if (r.canceled) return view();
  if (fs.statSync(r.filePaths[0]).size > 2_000_000) throw new Error('That file is too large to be a profile.');
  return renamed({ profile: store.importProfile(fs.readFileSync(r.filePaths[0], 'utf8')) });
});

app.whenReady().then(async () => {
  // Downloads in the background; restarts only when the operator presses the button, or on quit.
  setupUpdater({ app, ipcMain, autoUpdater, sendStatus: s => toWindow('updater:changed', s), isAllowed: fromWindow });
  state = store.load(stateFile());
  if (!state.imported) await importV1().catch(e => console.error('Could not read 1.x settings:', e.message)); // tries again next start
  // Camera and MIDI for this app's own pages only: every page it loads is a local file.
  const own = url => String(url).startsWith('file://');
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(ALLOWED.has(perm) && own(wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ALLOWED.has(perm) && (!wc || own(wc.getURL())));
  if (!state.show) commit({ show: switcher.cleanShow(null, state.canvas) });
  protocol.handle('sdmedia', media);
  const initial = { ...state.outputs };
  // never cover the screen the controls are on by itself
  if (initial.display === String(screen.getPrimaryDisplay().id)) initial.display = '';
  outputs = createOutputs({
    config: mixerConfig,
    initial,
    onWant: want => commit({ outputs: want }),
    // the controls keep the keyboard, or a clicker's Page Down would go to the screen window
    onOpened: () => setTimeout(() => { if (win && !win.isDestroyed()) win.focus(); }, 500),
    onReady: () => toWindow('outputs:ready'), // the drawing page sends the mixer its strokes
    onStatus: () => toWindow('outputs:changed', outputState()),
    onSignal: m => toWindow('monitor:signal', m),
    onBeam: onMixerBeam,
  });
  countdowns(); // notes what is on air now, so the first Go onto a countdown starts it
  screen.on('display-added', () => outputs.displaysChanged());
  screen.on('display-removed', () => outputs.displaysChanged());
  powerSaveBlocker.start('prevent-display-sleep');
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 960, minHeight: 640, backgroundColor: '#141414', autoHideMenuBar: true,
    title: store.APP_NAME,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.js') },
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (drawFull && (input.key === 'F11' || (input.meta && input.control && input.key.toLowerCase() === 'f'))) e.preventDefault(); // the shortcuts that would leave
    else if (input.key === 'F11') win.setFullScreen(!win.isFullScreen());
  });
  win.webContents.on('did-start-loading', () => setDrawFull(false)); // a reload starts windowed
  win.on('closed', () => { outputs.closeAll(); app.quit(); });
  // the window dies: it is loaded again, and the show and outputs carry on
  win.webContents.on('render-process-gone', (_e, d) => { if (d.reason !== 'clean-exit' && !win.isDestroyed()) win.reload(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'index.html'));
  if (state.beam.on) beamOn(true); // left on last time
});
app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
app.on('before-quit', () => { flush(); outputs?.closeAll(); remote.stop(); server.stop(); });
// The import window closes before the main one exists; that must not end the app.
app.on('window-all-closed', () => { if (win) app.quit(); });
