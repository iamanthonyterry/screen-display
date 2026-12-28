// Screen Display 2.0 shell: one window. Not part of the released 1.x app.
const { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, screen, session } = require('electron');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const qrcode = require('qrcode-generator');
const remote = require('../remote-server');
const { createOutputs, NDI_SIZES } = require('./outputs');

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
const ndiName = () => `${state.profile.outputName} Program`;

handle('canvas:settings', () => state.canvas);
handle('canvas:set', (key, value) => { later({ canvas: store.cleanCanvas({ ...state.canvas, [key]: value }) }); });
handle('outputs:state', () => outputState());
handle('outputs:set', (kind, value) => {
  if (kind === 'display') outputs.openDisplay(typeof value === 'string' ? value : '');
  else if (kind === 'ndi') value ? outputs.openNdi(ndiName(), state.ndiSize) : outputs.stopNdi();
  else if (kind === 'syphon') value ? outputs.openSyphon(ndiName()) : outputs.stopSyphon();
  else if (kind === 'ndiSize' && NDI_SIZES[value]) {
    commit({ ndiSize: value });
    if (outputs.status().ndi) outputs.openNdi(ndiName(), value);
  }
  return outputState();
});
const fromWindow = event => event.senderFrame === win?.webContents.mainFrame;
ipcMain.on('canvas:msg', (e, m) => { if (fromWindow(e) && m && typeof m === 'object') outputs.message(m); });
ipcMain.on('output:ready', e => outputs.ready(e.sender));
ipcMain.on('mixer:status', (e, s) => outputs.mixerStatus(e.sender, s));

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
  const on = outputs.status();
  if (state.profile.outputName !== before) {
    if (on.ndi) outputs.openNdi(ndiName(), state.ndiSize);
    if (on.syphon) outputs.openSyphon(ndiName());
  }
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
  outputs = createOutputs({ onReadyWanted: () => toWindow('outputs:ready'), onChange: () => toWindow('outputs:changed', outputState()) });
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
});
app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
app.on('before-quit', () => { flush(); outputs?.closeAll(); remote.stop(); });
// The import window closes before the main one exists; that must not end the app.
app.on('window-all-closed', () => { if (win) app.quit(); });
