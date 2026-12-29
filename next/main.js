// Screen Display 2.0 shell: one window. Not part of the released 1.x app.
const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, powerSaveBlocker, screen, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const qrcode = require('qrcode-generator');
const remote = require('../remote-server');
const { createOutputs, NDI_SIZES } = require('./outputs');
const switcher = require('./switcher');
const { createBeam } = require('./beam');
const { checkLocalNetwork, SETTINGS_URL } = require('../beam/electron/local-network.cjs');

const ALLOWED = new Set(['media', 'midi', 'midiSysex', 'fullscreen']);

app.setName(store.APP_NAME);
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
const view = () => ({ appName: store.APP_NAME, profile: state.profile, imported: Object.keys(state.canvas).length });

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
    if (event.senderFrame !== win?.webContents.mainFrame) throw new Error('Not allowed');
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
  show: state.show, take, name: `${state.profile.outputName} Program`, ndiSize: state.ndiSize, mediaDir: mediaDir(),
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
const beamView = () => ({ ...beam, qr: state.beam, port: server.httpPort });
const beamChanged = () => toWindow('beam:changed', beamView());
const qrOf = text => { const code = qrcode(0, 'M'); code.addData(String(text || '')); code.make(); return code.createDataURL(8, 16); };
const sendPhones = () => outputs?.beam({ devices: beam.devices, video: beam.video });

// Tells the phones which of them are on air or next, only when that changes.
function sendTally(force) {
  if (!beam.running) return;
  const on = outputs.status();
  const routed = ['display', 'ndi', 'syphon'].filter(k => on[k]).map(k => state.show.routes[k]);
  const next = switcher.tally(state.show, Date.now() < fadeEnds ? fadeFrom : state.show.program, routed);
  const key = JSON.stringify(next);
  if (key === sentTally && !force) return;
  sentTally = key;
  server.post('tally', next);
}

function joinAddress(url) { beam.setupUrl = url; beam.qrImage = qrOf(url); }

function onBeamEvent(name, data) {
  if (name === 'up') {
    Object.assign(beam, { running: true, error: '', info: data, mode: data.mode || 'show', video: data.settings?.video === 'on' });
    joinAddress(data.setupUrl);
    sendTally(true);
    outputs.push();
  } else if (name === 'down') {
    Object.assign(beam, { running: false, error: data.error || '', info: null, devices: [], teams: null, quiz: null });
    sendPhones();
    outputs?.push();
  } else if (name === 'offer') return outputs.beam({ offer: data });
  else if (name === 'state') { beam.devices = data; sendPhones(); }
  else if (name === 'mode') { beam.mode = data.mode; outputs.push(); }
  else if (name === 'teams') { beam.teams = data; outputs.push(); }
  else if (name === 'quiz') { beam.quiz = data; outputs.push(); }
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
    if (reply.teams) beam.teams = reply.teams;
    if (reply.quiz) beam.quiz = reply.quiz;
    if (route === 'mode') beam.mode = reply.mode;
    outputs.push();
    beamChanged();
  }
  return reply;
}

// A certificate for the organization's own domain: two files, then the server starts again.
async function beamDomain(domain) {
  if (!domain) {
    const reply = await server.request('domain', { mode: 'local' });
    if (reply.ok) { await server.restart(); }
    return reply;
  }
  const pick = async title => {
    const r = await dialog.showOpenDialog(win, { title, message: title, filters: [{ name: 'PEM', extensions: ['pem', 'crt', 'cer', 'key', 'txt'] }] });
    if (r.canceled) return null;
    if (fs.statSync(r.filePaths[0]).size > 200_000) throw new Error('That file is too large to be a certificate.');
    return fs.readFileSync(r.filePaths[0], 'utf8');
  };
  const cert = await pick('Choose the certificate chain file');
  const key = cert === null ? null : await pick('Choose the private key file');
  if (key === null) return { ok: false, error: '' };
  const reply = await server.request('domain', { mode: 'public', domain: String(domain), cert, key });
  if (reply.ok) await server.restart();
  return reply;
}

// One operator action. Scene numbers (keys and MIDI) are turned into references here.
function act(a) {
  if (!a || typeof a !== 'object') return state.show;
  if (a.t === 'scene' && a.n) a = { t: 'preview', ref: state.show.scenes[a.n - 1]?.id };
  // pictures are added by source:image only, which copies the file in
  if (a.t === 'addSource' && a.source?.type === 'image') return state.show;
  if (a.t === 'cut' || a.t === 'fade') {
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
  later({ show: switcher.cleanShow(switcher.act(state.show, a)) });
  outputs.push();
  toWindow('switcher:changed', state.show);
  sendTally();
  if (fadeEnds) setTimeout(sendTally, fadeEnds - Date.now() + 50);
  return state.show;
}
handle('beam:state', () => beamView());
handle('beam:on', on => beamOn(!!on));
handle('beam:request', (route, body) => beamRequest(String(route), body));
handle('beam:set', changes => { commit({ beam: store.cleanBeam({ ...state.beam, ...changes, on: state.beam.on }) }); outputs.push(); beamChanged(); return beamView(); });
handle('beam:view', on => { phonesView = !!on; outputs.push(); });
handle('beam:domain', domain => beamDomain(domain));
handle('beam:local-network', () => checkLocalNetwork({ platform: process.platform, packaged: app.isPackaged }));
handle('beam:network-settings', () => shell.openExternal(SETTINGS_URL));

handle('canvas:settings', () => state.canvas);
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
  outputs.push();
  toWindow('switcher:changed', state.show);
  return state.show;
});
// Asking for this list is what makes macOS ask for screen recording, so it runs only on request.
handle('screens', async () => (await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }))
  .filter(s => !s.name.startsWith('Screen Display')).map(s => ({ id: s.id, name: s.name })));
handle('outputs:state', () => outputState());
handle('outputs:set', (kind, value) => {
  if (kind === 'ndiSize' && NDI_SIZES[value]) { commit({ ndiSize: value }); outputs.push(); }
  else if (['display', 'ndi', 'syphon'].includes(kind)) outputs.set(kind, value);
  sendTally();
  return outputState();
});
const fromWindow = event => event.senderFrame === win?.webContents.mainFrame;
ipcMain.on('canvas:msg', (e, m) => { if (fromWindow(e) && m && typeof m === 'object') outputs.ink(m); });
ipcMain.on('monitor:signal', (e, m) => { if (fromWindow(e) && m && typeof m === 'object') outputs.signal(m); });
for (const channel of ['mixer:ready', 'mixer:signal', 'mixer:ndi-sources', 'mixer:status', 'mixer:beam']) ipcMain.on(channel, (e, p) => outputs.fromMixer(e.sender, channel, p));

let remoteOpts = null; // set while the remote is on
const phonePage = () => store.remotePage(fs.readFileSync(path.join(__dirname, '..', 'remote.html'), 'utf8'), state.profile.name);
handle('remote:start', opts => { remoteOpts = opts || {}; return remote.start(remoteOpts, phonePage()); });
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
  if (state.profile.name !== organization && remoteOpts) remote.start(remoteOpts, phonePage()); // same port: only the page changes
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
  state = store.load(stateFile());
  if (!state.imported) await importV1().catch(e => console.error('Could not read 1.x settings:', e.message)); // tries again next start
  // Camera and MIDI for this app's own pages only: every page it loads is a local file.
  const own = url => String(url).startsWith('file://');
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(ALLOWED.has(perm) && own(wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ALLOWED.has(perm) && (!wc || own(wc.getURL())));
  if (!state.show) commit({ show: switcher.cleanShow(null, state.canvas) });
  outputs = createOutputs({
    config: mixerConfig,
    onReady: () => toWindow('outputs:ready'), // the drawing page sends the mixer its strokes
    onStatus: () => toWindow('outputs:changed', outputState()),
    onSignal: m => toWindow('monitor:signal', m),
    onBeam: onMixerBeam,
  });
  screen.on('display-added', () => outputs.displaysChanged());
  screen.on('display-removed', () => outputs.displaysChanged());
  powerSaveBlocker.start('prevent-display-sleep');
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 960, minHeight: 640, backgroundColor: '#141414', autoHideMenuBar: true,
    title: store.APP_NAME,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.js') },
  });
  win.webContents.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen()); });
  win.on('closed', () => { outputs.closeAll(); app.quit(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'index.html'));
  if (state.beam.on) beamOn(true); // left on last time
});
app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
app.on('before-quit', () => { flush(); outputs?.closeAll(); remote.stop(); server.stop(); });
// The import window closes before the main one exists; that must not end the app.
app.on('window-all-closed', () => { if (win) app.quit(); });
