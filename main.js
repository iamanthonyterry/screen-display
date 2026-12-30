const { app, BrowserWindow, session, ipcMain, screen, dialog, shell, powerSaveBlocker, net } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const remote = require('./remote-server');
const control = require('./control-server');
const controlProtocol = require('./control-protocol');
const qrcode = require('qrcode-generator');
const syphon = require('./syphon');
const ndi = require('./ndi');
const { checkLocalNetwork, SETTINGS_URL } = require('./beam/electron/local-network.cjs');
const { setupUpdater } = require('./beam/electron/updater.cjs');
const { NOTICE_URL } = require('./beam/electron/update-notice.cjs');
const settingsExport = require('./settings-export');
const { restartServer: restartBeamProcess } = require('./beam/electron/server-lifecycle.cjs');

const ALLOWED = new Set(['media', 'midi', 'midiSysex', 'fullscreen']);
const BEAM_DIR = path.join(__dirname, 'beam');
const BEAM_HTTP_PORT = Number(process.env.PORT_HTTP || 8080);
const BEAM_CONSOLE_URL = `http://127.0.0.1:${BEAM_HTTP_PORT}/console`;
const NDI_SIZES = { '720': { w: 1280, h: 720 }, '1080': { w: 1920, h: 1080 }, '4k': { w: 3840, h: 2160 } };
const HEADLESS = process.argv.includes('--hidden');
const APP_NAME = 'Lifepoint Screen Display';
const APP_ICON = path.join(__dirname, 'build', 'icon.png');

// Use the product name and icon also when the app runs from source (pnpm start).
app.setName(APP_NAME);
// v1.0.x saved its settings under the package name. Keep that folder, so an update keeps them.
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(app.getPath('appData'), 'screen-display'));
if (process.platform === 'win32') app.setAppUserModelId('com.screendisplay.app');

// Two copies would fight over the ports, the settings and the NDI names. A second
// start only brings the first copy to the front.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (HEADLESS) return;
  if (!homeWin) return createHomeWindow();
  if (homeWin.isMinimized()) homeWin.restore();
  homeWin.show();
  homeWin.focus();
});

let homeWin = null;
let canvasWin = null; // the Canvas app (was Screen Display): drawing, MIDI, remote, output source
let beamWin = null; // the Beam dashboard, served by the Beam server on 127.0.0.1:8080
let beamServer = null;
let beamOpening = null; // promise while the Beam server and window start
let beamQuitting = false;
const beamAppToken = crypto.randomBytes(24).toString('hex'); // keeps this app's Beam window unlocked
let beamServerError = '';
let beamServerReady = false; // the current server has answered at least once

let outWin = null;
let outTarget = null;
let synWin = null; // offscreen copy of the output page whose frames are published to Syphon
let ndiWin = null; // offscreen copy of the output page whose frames are published to NDI
let viewSize = { w: 1280, h: 720 };
let ndiSizeKey = '1080'; // shared NDI size for Canvas and Beam
let canvasTarget = ''; // '', 'window', a display id, 'ndi' or 'syphon'
let canvasNote = '';
let canvasError = '';
let canvasWanted = ''; // the output last asked for, from the home page or Canopy; '' is off
let publishTimer = null;

const send = (w, ch, ...a) => { if (w && !w.isDestroyed()) w.webContents.send(ch, ...a); };
const isLocalBeam = url => url === `http://127.0.0.1:${BEAM_HTTP_PORT}` ||
  url.startsWith(`http://127.0.0.1:${BEAM_HTTP_PORT}/`) ||
  url === `http://localhost:${BEAM_HTTP_PORT}` ||
  url.startsWith(`http://localhost:${BEAM_HTTP_PORT}/`);

// ---------- saved launcher settings ----------
function settingsFile() { return path.join(app.getPath('userData'), 'launcher.json'); }
// Canopy control: off until someone turns it on, with a pairing key made on first run.
const controlSettings = { on: false, port: controlProtocol.DEFAULT_PORT, key: '' };
function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (saved && NDI_SIZES[saved.ndiSize]) ndiSizeKey = saved.ndiSize;
    if (saved && saved.control && typeof saved.control === 'object') {
      const c = saved.control;
      controlSettings.on = c.on === true;
      if (Number.isInteger(c.port) && c.port >= 1024 && c.port <= 65535) controlSettings.port = c.port;
      if (controlProtocol.isKey(c.key)) controlSettings.key = controlProtocol.normalizeKey(c.key);
    }
  } catch { /* first run */ }
  if (!controlSettings.key) { controlSettings.key = controlProtocol.newKey(); saveSettings(); }
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ ndiSize: ndiSizeKey, control: { ...controlSettings } }, null, 2));
  } catch { /* settings still work for this run */ }
  exportSettings();
}

// ---------- settings export for 2.0 (settings-export.js) ----------
let exportedCanvas = null;
let exportTimer = null;
function exportSettings() {
  clearTimeout(exportTimer);
  exportTimer = setTimeout(() => {
    try {
      const dir = app.getPath('userData');
      if (exportedCanvas === null) exportedCanvas = settingsExport.readExport(dir)?.canvas || {};
      settingsExport.writeExport(dir, settingsExport.buildExport({
        appVersion: app.getVersion(),
        launcher: { ndiSize: ndiSizeKey, control: { ...controlSettings } },
        canvas: exportedCanvas,
      }));
    } catch { /* the export is a copy; the app's own settings are unaffected */ }
  }, 500);
}
// Canvas sends its settings whenever they change, and once when it opens.
ipcMain.on('settings:canvas', (e, raw) => {
  if (!canvasWin || e.sender !== canvasWin.webContents || !raw || typeof raw !== 'object') return;
  const previous = exportedCanvas ?? settingsExport.readExport(app.getPath('userData'))?.canvas ?? {};
  exportedCanvas = settingsExport.cleanCanvas(raw, previous || {});
  exportSettings();
});

// ---------- home window ----------
function createHomeWindow() {
  homeWin = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 720,
    minHeight: 560,
    show: !HEADLESS,
    backgroundColor: '#0b0d10',
    autoHideMenuBar: true,
    title: APP_NAME,
    icon: APP_ICON,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js') },
  });
  homeWin.setMenuBarVisibility(false);
  homeWin.loadFile(path.join(__dirname, 'home.html'));
  homeWin.on('closed', () => { homeWin = null; });
}

function beamSupport() {
  if (process.platform !== 'win32') return { ok: true, reason: '' };
  const dir = beamCertDir();
  let hasDomain = false;
  try { hasDomain = Boolean(fs.readFileSync(path.join(dir, 'public-domain.txt'), 'utf8').trim()); } catch { /* none */ }
  if (hasDomain && beamHasCert()) return { ok: true, reason: '' };
  return {
    ok: false,
    reason: `Beam needs a public HTTPS certificate on Windows. Put public-domain.txt, server.crt and server.key in ${dir}, then open Beam again.`,
  };
}

function launcherState() {
  const support = beamSupport();
  return { canvas: Boolean(canvasWin), beam: Boolean(beamWin), beamAvailable: support.ok, beamReason: support.reason };
}
// Keep the display and the laptop awake while Canvas or Beam is open.
let awakeId = null;
function keepAwake() {
  const want = Boolean(canvasWin || beamWin);
  if (want === (awakeId !== null)) return;
  if (want) awakeId = powerSaveBlocker.start('prevent-display-sleep');
  else { powerSaveBlocker.stop(awakeId); awakeId = null; }
}
function sendState() {
  keepAwake();
  send(homeWin, 'launcher:state', launcherState());
}

// ---------- Canvas window ----------
function createCanvasWindow() {
  if (canvasWin) {
    if (canvasWin.isMinimized()) canvasWin.restore();
    canvasWin.show();
    canvasWin.focus();
    return canvasWin;
  }
  canvasWin = new BrowserWindow({
    width: 1280,
    height: 720,
    show: !HEADLESS,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    title: `${APP_NAME} — Canvas`,
    icon: APP_ICON,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js') },
  });
  canvasWin.setMenuBarVisibility(false);
  canvasWin.loadFile(path.join(__dirname, 'canvas.html'));
  canvasWin.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') canvasWin.setFullScreen(!canvasWin.isFullScreen());
  });
  canvasWin.on('closed', () => {
    stopCanvasOutput();
    closeOutput(); closeSyphon(); closeNdi(); closePreview();
    canvasWin = null;
    canvasWanted = '';
    canvasControl.reset();
    sendState();
    pushControlStatus();
  });
  canvasControl.reset();
  sendState();
  pushControlStatus();
  return canvasWin;
}

// ---------- displays (shared by the Canvas output selector) ----------
function listDisplays() {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: `Display ${i + 1}${d.id === primary ? ' (main)' : ''} — ${d.bounds.width}×${d.bounds.height}`,
  }));
}

// ---------- Canvas output windows ----------
function closeOutput() {
  const w = outWin;
  outWin = null; outTarget = null;
  if (w && !w.isDestroyed()) w.destroy();
}

function openOutput(target) {
  closeOutput();
  const base = {
    backgroundColor: '#000000', show: false, autoHideMenuBar: true, title: 'Lifepoint Canvas Output', icon: APP_ICON,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js') },
  };
  let w;
  if (target === 'window') {
    w = new BrowserWindow({ ...base, width: 640, height: 360, useContentSize: true });
  } else {
    const d = screen.getAllDisplays().find(d => String(d.id) === target);
    if (!d) return { ok: false, error: 'Display not found' };
    w = new BrowserWindow({
      ...base, x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
      frame: false, skipTaskbar: true, resizable: false, fullscreenable: true,
    });
  }
  outWin = w; outTarget = target;
  w.setMenuBarVisibility(false);
  w.loadFile(path.join(__dirname, 'output.html'));
  w.once('ready-to-show', () => {
    if (w.isDestroyed()) return;
    w.show();
    if (target !== 'window') {
      w.setAlwaysOnTop(true, 'screen-saver');
      if (process.platform === 'darwin') w.setSimpleFullScreen(true); else w.setFullScreen(true);
    }
  });
  w.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') w.close();
  });
  w.on('closed', () => {
    if (outWin === w) { outWin = null; outTarget = null; }
    send(canvasWin, 'output:closed');
    if (canvasTarget === target) {
      canvasTarget = ''; canvasNote = ''; canvasError = '';
      sendState();
      pushControlStatus();
    }
  });
  return { ok: true };
}

// Syphon renders the same output page offscreen at the drawing area's size (no letterboxing)
// and hands each painted frame to the Syphon server.
function closeSyphon() {
  const w = synWin;
  synWin = null;
  syphon.stop();
  if (w && !w.isDestroyed()) w.destroy();
}

function fitSyphonWindow() {
  if (!synWin || synWin.isDestroyed()) return;
  const clamp = v => Math.min(4096, Math.max(16, Math.round(v)));
  const w = clamp(viewSize.w), h = clamp(viewSize.h);
  const [cw, ch] = synWin.getContentSize();
  if (cw !== w || ch !== h) synWin.setContentSize(w, h);
}

function openSyphon() {
  closeSyphon();
  const r = syphon.start('Lifepoint Canvas');
  if (!r.ok) return r;
  const w = synWin = new BrowserWindow({
    show: false, width: 1280, height: 720, useContentSize: true, backgroundColor: '#000000',
    webPreferences: { contextIsolation: true, sandbox: true, offscreen: true, preload: path.join(__dirname, 'preload.js') },
  });
  w.webContents.setFrameRate(30);
  w.webContents.on('paint', (_e, _dirty, image) => {
    const { width, height } = image.getSize();
    syphon.publish(image.toBitmap(), width, height);
  });
  w.on('closed', () => { if (synWin === w) { synWin = null; syphon.stop(); } });
  fitSyphonWindow();
  w.loadFile(path.join(__dirname, 'output.html'));
  return { ok: true };
}

// NDI: same offscreen output page as Syphon, published as an NDI source.
function closeNdi() {
  const w = ndiWin;
  ndiWin = null;
  ndi.stop();
  if (w && !w.isDestroyed()) w.destroy();
}

function fitNdiWindow() {
  if (!ndiWin || ndiWin.isDestroyed()) return;
  const [cw, ch] = ndiWin.getContentSize();
  if (cw !== ndiSize.w || ch !== ndiSize.h) ndiWin.setContentSize(ndiSize.w, ndiSize.h);
}
let ndiSize = NDI_SIZES['1080'];

function cleanNdiSize(opts) {
  const w = Math.round(Number(opts && opts.w)), h = Math.round(Number(opts && opts.h));
  return Object.values(NDI_SIZES).some(s => s.w === w && s.h === h) ? { w, h } : { w: 1920, h: 1080 };
}

async function openNdi(opts) {
  closeNdi();
  ndiSize = cleanNdiSize(opts);
  const r = await ndi.start();
  if (!r.ok) return r;
  const w = ndiWin = new BrowserWindow({
    show: false, width: ndiSize.w, height: ndiSize.h, useContentSize: true,
    transparent: true, hasShadow: false, backgroundColor: '#00000000',
    webPreferences: { contextIsolation: true, sandbox: true, offscreen: true, preload: path.join(__dirname, 'preload.js') },
  });
  w.webContents.setFrameRate(30);
  w.webContents.on('paint', (_e, _dirty, image) => {
    const { width, height } = image.getSize();
    const out = width === ndiSize.w && height === ndiSize.h
      ? image : image.resize({ width: ndiSize.w, height: ndiSize.h, quality: 'best' });
    ndi.publish(out.toBitmap(), ndiSize.w, ndiSize.h);
  });
  w.on('closed', () => { if (ndiWin === w) { ndiWin = null; ndi.stop(); } });
  fitNdiWindow();
  w.loadFile(path.join(__dirname, 'output.html'));
  return { ok: true, name: r.name, width: ndiSize.w, height: ndiSize.h };
}

function updateCanvasNote() {
  if (canvasTarget === 'syphon') {
    const has = syphon.hasClients();
    canvasNote = has ? 'Syphon: publishing — a client is connected' : 'Syphon: publishing as "Lifepoint Canvas"';
  } else if (canvasTarget === 'ndi') {
    const s = ndi.status();
    const d = NDI_SIZES[ndiSizeKey] || NDI_SIZES['1080'];
    const size = ` (${d.w}×${d.h})`;
    canvasNote = s.clients ? `NDI: publishing — ${s.clients} connection${s.clients === 1 ? '' : 's'}${size}` : `NDI: publishing as "${s.name}"${size}`;
  } else {
    canvasNote = '';
  }
}

function stopCanvasOutput() {
  clearInterval(publishTimer);
  publishTimer = null;
  const prev = canvasTarget;
  canvasTarget = ''; canvasNote = ''; canvasError = '';
  if (prev === 'syphon') closeSyphon();
  else if (prev === 'ndi') closeNdi();
  else if (prev) closeOutput();
}

// One change at a time: NDI takes a moment to start, and Canvas can close meanwhile.
let canvasOutputJob = Promise.resolve();
function setCanvasOutput(target) {
  const job = canvasOutputJob.then(async () => {
    const r = await changeCanvasOutput(target);
    // What was asked for and worked is what should stay on. Canopy reports it as lost if it stops.
    canvasWanted = r.ok ? canvasTarget : '';
    pushControlStatus();
    return r;
  });
  canvasOutputJob = job.catch(() => {});
  return job;
}

async function changeCanvasOutput(target) {
  const win = canvasWin;
  if (!win) return { ok: false, error: 'Open Canvas first' };
  const want = typeof target === 'string' ? target : '';
  if (want === canvasTarget) {
    if (want === 'ndi') { updateCanvasNote(); return { ok: true }; }
    return { ok: true };
  }
  stopCanvasOutput();
  if (!want) return { ok: true };
  let r;
  if (want === 'syphon') r = openSyphon();
  else if (want === 'ndi') r = await openNdi(NDI_SIZES[ndiSizeKey] || NDI_SIZES['1080']);
  else r = openOutput(want);
  if (canvasWin !== win) {
    closeNdi();
    return { ok: false, error: 'Canvas was closed' };
  }
  if (!r.ok) {
    canvasError = r.error || 'Could not start the output';
    canvasTarget = ''; canvasNote = '';
    return { ok: false, error: canvasError };
  }
  canvasTarget = want; canvasError = ''; canvasNote = '';
  if (want === 'syphon' || want === 'ndi') {
    clearInterval(publishTimer);
    publishTimer = setInterval(() => { updateCanvasNote(); }, 2000);
    publishTimer.unref?.();
  }
  return { ok: true };
}

// ---------- Canvas rendering IPC ----------
ipcMain.handle('remote:start', (_e, opts) => remote.start(opts || {}));
ipcMain.handle('remote:stop', () => remote.stop());
ipcMain.handle('remote:qr', (_e, text) => {
  const qr = qrcode(0, 'M');
  qr.addData(String(text || ''));
  qr.make();
  const n = qr.getModuleCount(), m = 2, size = n + m * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + m},${r + m}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
});

// Canvas window -> output windows (stroke / background / view messages)
ipcMain.on('output:msg', (e, m) => {
  if (!canvasWin || e.sender !== canvasWin.webContents || !m || typeof m !== 'object') return;
  const v = m.t === 'state' ? m.view : m.t === 'view' ? m : null;
  if (v && v.w > 0 && v.h > 0) { viewSize = { w: v.w, h: v.h }; fitSyphonWindow(); }
  send(outWin, 'output:msg', m);
  send(synWin, 'output:msg', m);
  send(ndiWin, 'output:msg', m);
  send(prevWin, 'output:msg', m);
});
// An output window finished loading: Canvas replies with a full state snapshot.
ipcMain.on('output:ready', e => {
  if (ndiWin && e.sender === ndiWin.webContents) send(ndiWin, 'output:msg', { t: 'ndiFrame' });
  if ((outWin && e.sender === outWin.webContents) || (synWin && e.sender === synWin.webContents) ||
      (ndiWin && e.sender === ndiWin.webContents) || (prevWin && e.sender === prevWin.webContents)) {
    send(canvasWin, 'output:ready');
  }
});

// ---------- Beam server and window ----------
function beamCertDir() {
  if (process.env.BEAM_CERT_DIR) return process.env.BEAM_CERT_DIR;
  return app.isPackaged ? path.join(app.getPath('userData'), 'beam-certs') : path.join(BEAM_DIR, 'certs');
}

function beamScriptPath(name) {
  const p = path.join(BEAM_DIR, name);
  return app.isPackaged ? p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`) : p;
}

function beamHasCert() {
  const dir = beamCertDir();
  return fs.existsSync(path.join(dir, 'server.crt')) && fs.existsSync(path.join(dir, 'server.key'));
}

function makeBeamCert() {
  if (process.platform === 'win32') return false;
  const dir = beamCertDir();
  const out = spawnSync('bash', [beamScriptPath('make-cert.sh')], {
    cwd: app.getPath('userData'),
    stdio: 'inherit',
    env: { ...process.env, CERT_DIR: dir },
  });
  return out.status === 0 && beamHasCert();
}

function fetchBeamInfo() {
  return new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${BEAM_HTTP_PORT}/api/info`, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(1000, () => { req.destroy(); resolve(null); });
    req.end();
  });
}

async function beamServerIsUp() { return Boolean(await fetchBeamInfo()); }

async function waitForBeamServer(timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await beamServerIsUp()) { beamServerReady = true; return true; }
    if (!beamServer) return false;
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

function startBeamServer() {
  beamServerError = '';
  beamServerReady = false;
  const child = spawn(process.execPath, [path.join(BEAM_DIR, 'server.mjs')], {
    cwd: app.getPath('userData'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BEAM_CERT_DIR: beamCertDir(), BEAM_STOP_WITH_PARENT: '1', BEAM_APP_TOKEN: beamAppToken },
    stdio: ['pipe', 'pipe', 'pipe'], // stdin closes if this app dies, and the server then stops
  });
  beamServer = child;
  child.stdout.on('data', d => process.stdout.write(`[beam] ${d}`));
  child.stderr.on('data', d => {
    beamServerError = (beamServerError + String(d)).slice(-1600);
    process.stderr.write(`[beam] ${d}`);
  });
  child.on('exit', (code, signal) => {
    if (beamServer !== child) return;
    beamServer = null;
    if (signal) console.error(`[beam] server stopped by signal ${signal}`);
    else if (code) console.error(`[beam] server stopped with code ${code}`);
    // The Beam window and the phones need the server. Start it again after a short
    // wait, but not if it never worked: opening Beam reports that error.
    if (!beamQuitting && (beamWin || beamServerReady)) {
      console.error('[beam] restarting server in 1000 ms');
      setTimeout(async () => {
        if (beamQuitting || beamServer) return;
        if (await beamServerIsUp()) return;
        startBeamServer();
        waitForBeamServer();
      }, 1000);
    }
  });
}

function stopBeamServer() {
  const child = beamServer;
  beamServer = null;
  if (!child) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (done) return; done = true; resolve(); };
    if (child.exitCode !== null || child.signalCode !== null) return finish();
    child.once('exit', finish);
    try { child.kill(); } catch { return finish(); }
    setTimeout(finish, 2000).unref?.();
  });
}

async function ensureBeamServer() {
  if (await beamServerIsUp()) return { ok: true };
  const dir = beamCertDir();
  // A public-domain.txt that cannot be read would make the server stop at once.
  try {
    const text = fs.readFileSync(path.join(dir, 'public-domain.txt'), 'utf8').trim();
    if (!text) return { ok: false, error: 'beam-certs/public-domain.txt is empty. Remove it to use a local certificate.' };
  } catch (err) {
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return { ok: false, error: `Could not read public-domain.txt: ${err.message}` };
  }
  if (!beamHasCert()) {
    if (process.platform === 'win32') return { ok: false, error: beamSupport().reason };
    if (!makeBeamCert()) {
      return { ok: false, error: 'The Beam certificate could not be made. Run make-cert.sh in the beam folder, then open Beam again.' };
    }
  }
  startBeamServer();
  if (await waitForBeamServer()) return { ok: true };
  const detail = beamServerError.trim();
  return { ok: false, error: detail || `The Beam server did not start. Another program may use port ${BEAM_HTTP_PORT}.` };
}

function createBeamWindow() {
  if (beamWin) {
    if (beamWin.isMinimized()) beamWin.restore();
    beamWin.show();
    beamWin.focus();
    return beamWin;
  }
  beamWin = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    show: !HEADLESS,
    backgroundColor: '#0b0d10',
    autoHideMenuBar: true,
    title: `${APP_NAME} — Beam`,
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(BEAM_DIR, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  beamWin.setMenuBarVisibility(false);
  beamWin.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalBeam(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { backgroundColor: '#000000', autoHideMenuBar: true } };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });
  beamWin.webContents.on('will-navigate', (event, url) => {
    if (!isLocalBeam(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });
  beamWin.webContents.on('did-finish-load', () => send(beamWin, 'beam:ndi-size', ndiSizeKey));
  beamWin.loadURL(BEAM_CONSOLE_URL);
  beamWin.on('closed', () => {
    beamWin = null;
    beamInfo = null;
    sendState();
    pushControlStatus();
  });
  return beamWin;
}

function beamOriginAllowed(event) {
  const url = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  return isLocalBeam(url);
}

function openLocalNetworkSettings() {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise(resolve => {
    try {
      const child = spawn('/usr/bin/open', ['-n', '-b', 'com.apple.systempreferences', SETTINGS_URL], { stdio: 'ignore' });
      child.once('error', () => resolve(false));
      child.once('exit', code => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function restartBeamServer() {
  return restartBeamProcess({
    hasServer: Boolean(beamServer),
    stopServer: stopBeamServer,
    serverIsUp: beamServerIsUp,
    ensureServer: async () => (await ensureBeamServer()).ok,
    reload: () => { if (beamWin && !beamWin.isDestroyed()) beamWin.reload(); },
  });
}

// quiet: asked from the network, where nobody may be at this computer to close an error box.
async function openBeamWindow({ quiet = false } = {}) {
  if (beamWin) { createBeamWindow(); return { ok: true }; }
  const support = beamSupport();
  if (!support.ok) return { ok: false, error: support.reason };
  if (!beamOpening) {
    beamOpening = (async () => {
      const r = await ensureBeamServer();
      if (!r.ok) {
        if (process.platform !== 'win32' && !quiet) dialog.showErrorBox('Lifepoint Screen Display — Beam', r.error);
        return r;
      }
      await session.defaultSession.cookies.set({ url: BEAM_CONSOLE_URL, name: 'beam_host', value: beamAppToken, httpOnly: true, sameSite: 'lax' });
      createBeamWindow();
      sendState();
      pushControlStatus();
      return { ok: true };
    })().finally(() => { beamOpening = null; });
  }
  return beamOpening;
}

// Main process -> Beam server API (outputs and status). This uses
// the Beam window's host cookie, so a host PIN does not block it.
async function beamApi(method, pathname, payload) {
  const [host] = await session.defaultSession.cookies.get({ url: BEAM_CONSOLE_URL, name: 'beam_host' });
  const headers = host ? { Cookie: `beam_host=${host.value}` } : {};
  return new Promise(resolve => {
    const body = method === 'POST' ? JSON.stringify(payload || {}) : '';
    const req = http.request({
      host: '127.0.0.1', port: BEAM_HTTP_PORT, path: pathname, method,
      headers: method === 'POST' ? { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : headers,
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data || '{}')); } catch { resolve({ ok: false, error: 'Bad reply from Beam' }); }
      });
    });
    req.on('error', () => resolve({ ok: false, error: 'Beam is not open' }));
    req.setTimeout(3000, () => { req.destroy(); resolve({ ok: false, error: 'Beam did not answer' }); });
    if (body) req.write(body);
    req.end();
  });
}

async function getStatus() {
  if (canvasTarget === 'syphon' || canvasTarget === 'ndi') updateCanvasNote();
  const sy = syphon.available();
  const nd = await ndi.available();
  const out = {
    canvas: {
      open: Boolean(canvasWin), target: canvasTarget, note: canvasNote, error: canvasError,
      avail: {
        syphon: sy.ok, syphonError: sy.ok ? '' : (sy.error || 'Syphon is not available'),
        syphonHide: !sy.ok && process.platform !== 'darwin',
        ndi: nd.ok, ndiError: nd.ok ? '' : (nd.error || 'NDI is not available'),
      },
    },
    beam: { open: Boolean(beamWin), ndi: null, syphon: null },
    ndiSize: ndiSizeKey,
  };
  if (beamWin) {
    const [n, s] = await Promise.all([beamApi('GET', '/api/ndi'), beamApi('GET', '/api/syphon')]);
    if (n && (n.name || n.on !== undefined || n.available !== undefined)) out.beam.ndi = n;
    if (s && (s.name || s.on !== undefined || s.available !== undefined)) out.beam.syphon = s;
  }
  return out;
}

// ---------- launcher IPC (home page) ----------
ipcMain.handle('launcher:state', () => launcherState());
ipcMain.handle('launcher:open-canvas', () => { createCanvasWindow(); return launcherState(); });
ipcMain.handle('launcher:close-canvas', () => new Promise(resolve => {
  if (!canvasWin) return resolve(launcherState());
  canvasWin.once('closed', () => resolve(launcherState()));
  canvasWin.close();
}));
ipcMain.handle('launcher:open-beam', () => openBeamWindow().then(r => ({ ...r, ...launcherState() })));
ipcMain.handle('launcher:close-beam', () => new Promise(resolve => {
  if (!beamWin) return resolve(launcherState());
  beamWin.once('closed', () => resolve(launcherState()));
  beamWin.close();
}));
ipcMain.handle('launcher:displays', () => listDisplays());
ipcMain.handle('launcher:status', () => getStatus());
ipcMain.handle('launcher:set-canvas-output', (_e, target) => setCanvasOutput(target));
async function setNdiSize(key) {
  if (!NDI_SIZES[key]) return { ok: false, error: 'Bad NDI size' };
  if (key === ndiSizeKey) return { ok: true, ndiSize: ndiSizeKey, already: true };
  ndiSizeKey = key;
  saveSettings();
  send(beamWin, 'beam:ndi-size', ndiSizeKey);
  if (canvasTarget === 'ndi') {
    stopCanvasOutput();
    await setCanvasOutput('ndi');
  }
  pushControlStatus();
  return { ok: true, ndiSize: ndiSizeKey };
}
ipcMain.handle('launcher:set-ndi-size', (_e, key) => setNdiSize(key));
async function setBeamOutput(kind, on) {
  if (kind !== 'ndi' && kind !== 'syphon') return { ok: false, error: 'Unknown output' };
  if (!beamWin) return { ok: false, error: 'Open Beam first' };
  const r = await beamApi('POST', `/api/${kind}/${on ? 'start' : 'stop'}`);
  if (r && r.error === 'locked') return { ok: false, error: 'Unlock the Beam window first' };
  pushControlStatus();
  return r;
}
ipcMain.handle('launcher:set-beam-output', (_e, kind, on) => setBeamOutput(kind, on));

// ---------- Canopy control (control-server.js, docs/canopy-control.md) ----------
// Canopy, or another show controller with the pairing key, reads the status below, gets events and a
// preview picture, and sends commands. Canvas commands go to the Canvas window, which answers each one.
let controlError = '';
let controlStatus = null; // the last status sent, for working out events
let controlPushing = false;
let controlPushAgain = false;
let controlTimer = null;
let controlTick = null;
let beamInfo = null; // Beam's own status, read while Canopy is connected and Beam is open
let beamInfoAt = 0;
let bonjour = null;
let computerNameCache = '';

function computerName() {
  if (computerNameCache) return computerNameCache;
  let name = '';
  if (process.platform === 'darwin') {
    try { name = spawnSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 1000 }).stdout.trim(); } catch { /* use the host name */ }
  }
  computerNameCache = (name || os.hostname().replace(/\.local$/, '') || 'Screen Display').slice(0, 60);
  return computerNameCache;
}

// The Canvas window's side: it reports its state and answers commands by id.
const canvasControl = {
  state: null,
  ready: false,
  waiters: [],
  pending: new Map(),
  seq: 0,
  reset() {
    this.state = null;
    this.ready = false;
    for (const p of this.pending.values()) p.resolve({ ok: false, error: 'Canvas was closed' });
    this.pending.clear();
  },
  whenReady(ms) {
    if (this.ready) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = v => { clearTimeout(t); this.waiters = this.waiters.filter(w => w !== done); resolve(v); };
      const t = setTimeout(() => done(false), ms);
      this.waiters.push(done);
    });
  },
  async call(cmd) {
    const win = canvasWin;
    if (!win) return { ok: false, error: 'Open Canvas first' };
    if (!(await this.whenReady(8000)) || canvasWin !== win) return { ok: false, error: 'Canvas is not ready' };
    const id = ++this.seq;
    return new Promise(resolve => {
      const t = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, error: 'Canvas did not answer' }); }, 4000);
      this.pending.set(id, { resolve: r => { clearTimeout(t); resolve(r); } });
      send(win, 'control:cmd', id, cmd);
    });
  },
};

ipcMain.on('control:canvas-ready', e => {
  if (!canvasWin || e.sender !== canvasWin.webContents) return;
  canvasControl.ready = true;
  for (const w of [...canvasControl.waiters]) w(true);
});
ipcMain.on('control:canvas-state', (e, st) => {
  if (!canvasWin || e.sender !== canvasWin.webContents || !st || typeof st !== 'object') return;
  canvasControl.state = st;
  pushControlStatus();
});
ipcMain.on('control:canvas-event', (e, name, detail) => {
  if (!canvasWin || e.sender !== canvasWin.webContents || typeof name !== 'string') return;
  control.sendEvent(name.slice(0, 40), detail && typeof detail === 'object' ? detail : undefined);
});
ipcMain.on('control:canvas-result', (e, id, r) => {
  if (!canvasWin || e.sender !== canvasWin.webContents) return;
  const p = canvasControl.pending.get(id);
  if (!p) return;
  canvasControl.pending.delete(id);
  p.resolve(r && typeof r === 'object' ? r : { ok: false, error: 'No answer' });
});

async function refreshBeamInfo(force) {
  if (!beamWin) { beamInfo = null; return; }
  if (!force && Date.now() - beamInfoAt < 2000) return;
  beamInfoAt = Date.now();
  const [info, n, s] = await Promise.all([beamApi('GET', '/api/info'), beamApi('GET', '/api/ndi'), beamApi('GET', '/api/syphon')]);
  if (!beamWin) { beamInfo = null; return; }
  beamInfo = {
    mode: info && info.mode, color: info && info.settings && info.settings.color,
    phones: info && Number.isInteger(info.phones) ? info.phones : null,
    joinUrl: (info && info.joinUrl) || '', locked: Boolean(info && info.locked),
    ndi: n && (n.on !== undefined || n.available !== undefined) ? { on: Boolean(n.on), available: n.available !== false, name: n.name || '' } : null,
    syphon: s && (s.on !== undefined || s.available !== undefined) ? { on: Boolean(s.on), available: s.available !== false, name: s.name || '' } : null,
  };
}

let availCache = null;
let availAt = 0;
async function outputAvailability() {
  if (availCache && Date.now() - availAt < 30000) return availCache;
  const sy = syphon.available();
  const nd = await ndi.available();
  availCache = { ndi: nd.ok, syphon: sy.ok && process.platform === 'darwin' };
  availAt = Date.now();
  return availCache;
}

async function buildControlStatus() {
  if (canvasTarget === 'syphon' || canvasTarget === 'ndi') updateCanvasNote();
  await refreshBeamInfo(false);
  const support = beamSupport();
  const b = beamInfo || {};
  const displays = listDisplays();
  const targetLabel = t => !t ? 'Off' : t === 'window' ? 'Window' : t === 'ndi' ? 'NDI' : t === 'syphon' ? 'Syphon'
    : (displays.find(d => d.id === t) || { label: 'Display' }).label;
  return {
    protocol: controlProtocol.PROTOCOL,
    app: { name: APP_NAME, version: app.getVersion(), platform: process.platform, computer: computerName() },
    canvas: canvasWin ? { open: true, ready: Boolean(canvasControl.state), ...(canvasControl.state || {}) } : { open: false },
    output: {
      target: canvasTarget, label: targetLabel(canvasTarget), wanted: canvasWanted, note: canvasNote, error: canvasError,
      ndiSize: ndiSizeKey, displays, available: await outputAvailability(),
    },
    beam: {
      available: support.ok, reason: support.reason, open: Boolean(beamWin),
      ...(beamWin ? {
        mode: b.mode || '', color: b.color || '', phones: b.phones, joinUrl: b.joinUrl || '', locked: Boolean(b.locked),
        ndi: b.ndi, syphon: b.syphon,
      } : {}),
    },
    clients: control.clients().map(c => ({ name: c.name, app: c.app })),
  };
}

// Sends the status when it changed, and the events the change makes. One at a time; a change while one
// is being built is picked up straight after.
async function pushControlStatus() {
  if (!control.running()) return;
  clearTimeout(controlTimer);
  controlTimer = setTimeout(async () => {
    if (controlPushing) { controlPushAgain = true; return; }
    controlPushing = true;
    try {
      do {
        controlPushAgain = false;
        if (!control.clients().length) { controlStatus = null; break; }
        const next = await buildControlStatus();
        const sig = JSON.stringify(next);
        if (controlStatus && JSON.stringify(controlStatus) === sig) continue;
        for (const ev of controlProtocol.statusEvents(controlStatus, next)) control.sendEvent(ev.name, ev.detail);
        controlStatus = next;
        control.sendStatus(next);
      } while (controlPushAgain);
    } finally {
      controlPushing = false;
    }
  }, 80);
}

// ----- preview: the Canvas output, rendered small offscreen, as JPEG while a client asks for it -----
let prevWin = null;
let prevSize = null;

function closePreview() {
  const w = prevWin;
  prevWin = null; prevSize = null;
  if (w && !w.isDestroyed()) w.destroy();
}

function syncPreview() {
  const want = control.running() && canvasWin ? control.previewWanted() : null;
  if (!want) { closePreview(); return; }
  const aspect = viewSize.w > 0 && viewSize.h > 0 ? viewSize.h / viewSize.w : 9 / 16;
  const w = want.width, h = Math.max(90, Math.min(960, Math.round(want.width * aspect / 2) * 2));
  if (prevWin && !prevWin.isDestroyed()) {
    if (!prevSize || prevSize.w !== w || prevSize.h !== h) { prevWin.setContentSize(w, h); prevSize = { w, h }; }
    prevWin.webContents.setFrameRate(want.fps);
    prevWin.webContents.invalidate(); // a still picture paints once; this sends it again for new clients
    return;
  }
  const win = prevWin = new BrowserWindow({
    show: false, width: w, height: h, useContentSize: true, backgroundColor: '#000000',
    webPreferences: { contextIsolation: true, sandbox: true, offscreen: true, preload: path.join(__dirname, 'preload.js') },
  });
  prevSize = { w, h };
  win.webContents.setFrameRate(want.fps);
  win.webContents.on('paint', (_e, _dirty, image) => {
    const { width, height } = image.getSize();
    if (image.isEmpty() || !width || !height) return; // the first paint, before the page has drawn, is empty
    control.sendPreview(image.toJPEG(70), width, height);
  });
  win.on('closed', () => { if (prevWin === win) { prevWin = null; prevSize = null; } });
  win.loadFile(path.join(__dirname, 'output.html'));
}

// ----- commands from the network -----
const already = r => ({ ...r, ok: true, already: true });

async function runControlCommand(cmd) {
  const c = cmd.c;
  if (c.startsWith('pen.') || c.startsWith('ink.') || c.startsWith('area.') || c.startsWith('background.') ||
      c.startsWith('notes.') || c.startsWith('remote.')) {
    const r = await canvasControl.call(cmd);
    pushControlStatus();
    return r;
  }
  switch (c) {
    case 'canvas.open':
      if (canvasWin) return already({});
      createCanvasWindow();
      await canvasControl.whenReady(8000);
      return { ok: true };
    case 'canvas.close':
      if (!canvasWin) return already({});
      return new Promise(resolve => {
        canvasWin.once('closed', () => resolve({ ok: true }));
        canvasWin.close();
      });
    case 'canvas.output': {
      if (!canvasWin) return { ok: false, error: 'Open Canvas first' };
      if (cmd.target === canvasTarget && cmd.target === canvasWanted) return already({});
      if (/^\d+$/.test(cmd.target) && !listDisplays().some(d => d.id === cmd.target)) return { ok: false, error: 'Display not found' };
      return setCanvasOutput(cmd.target);
    }
    case 'ndi.size': return setNdiSize(cmd.size);
    case 'beam.open': {
      if (beamWin) return already({});
      const r = await openBeamWindow({ quiet: true });
      return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || 'Beam did not open' };
    }
    case 'beam.close':
      if (!beamWin) return already({});
      return new Promise(resolve => {
        beamWin.once('closed', () => resolve({ ok: true }));
        beamWin.close();
      });
    case 'beam.output': {
      if (!beamWin) return { ok: false, error: 'Open Beam first' };
      await refreshBeamInfo(true);
      const cur = beamInfo && beamInfo[cmd.kind];
      if (cur && cur.on === cmd.on) return already({});
      return beamResult(await setBeamOutput(cmd.kind, cmd.on));
    }
  }
  if (!beamWin) return { ok: false, error: 'Open Beam first' };
  let r;
  switch (c) {
    case 'beam.mode':
      await refreshBeamInfo(true);
      if (beamInfo && beamInfo.mode === cmd.mode) return already({});
      r = await beamApi('POST', '/api/mode', { mode: cmd.mode });
      break;
    case 'beam.color':
      await refreshBeamInfo(true);
      if (beamInfo && beamInfo.color === cmd.color) return already({});
      r = await beamApi('POST', '/api/color', { color: cmd.color });
      break;
    case 'beam.start': r = await beamApi('POST', '/api/start', controlProtocol.beamShow(cmd)); break;
    case 'beam.stop': r = await beamApi('POST', '/api/stop'); break;
    case 'beam.flash': r = await beamApi('POST', '/api/flash', { onMs: cmd.ms }); break;
    default: return { ok: false, error: 'Unknown command' };
  }
  await refreshBeamInfo(true);
  pushControlStatus();
  return beamResult(r);
}

function beamResult(r) {
  if (!r) return { ok: false, error: 'Beam did not answer' };
  if (r.error === 'locked') return { ok: false, error: 'Unlock the Beam window first' };
  return r.ok === false || r.error ? { ok: false, error: String(r.error || 'Beam said no') } : { ok: true };
}

// ----- Bonjour, so Canopy finds this computer. The Mac's own responder does the work. -----
function advertise(port) {
  unadvertise();
  if (process.platform !== 'darwin') return; // on Windows, Canopy takes the address typed in
  try {
    const name = `Screen Display on ${computerName()}`.slice(0, 63);
    const child = spawn('/usr/bin/dns-sd', ['-R', name, controlProtocol.SERVICE_TYPE, 'local', String(port),
      `protocol=${controlProtocol.PROTOCOL}`, `version=${app.getVersion()}`], { stdio: 'ignore' });
    child.on('error', () => { if (bonjour === child) bonjour = null; });
    child.on('exit', () => { if (bonjour === child) bonjour = null; });
    bonjour = child;
  } catch { bonjour = null; }
}
function unadvertise() {
  const child = bonjour;
  bonjour = null;
  if (child) { try { child.kill(); } catch { /* already gone */ } }
}

// ----- turning it on and off, from the home page -----
// This computer's addresses on the network, to type into Canopy when it can't find Screen Display by itself.
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.') && !out.includes(i.address)) out.push(i.address);
    }
  }
  return out;
}

function controlState() {
  const r = control.running();
  return {
    on: controlSettings.on, port: controlSettings.port, key: controlProtocol.formatKey(controlSettings.key),
    running: Boolean(r), error: controlError, computer: computerName(), addresses: lanAddresses(),
    clients: control.clients().map(c => ({ name: c.name, app: c.app, preview: false })),
  };
}

function sendControlState() { send(homeWin, 'control:state', controlState()); }

async function applyControl() {
  await stopControl();
  controlError = '';
  if (!controlSettings.on) { sendControlState(); return controlState(); }
  const r = await control.start({
    port: controlSettings.port,
    key: controlSettings.key,
    info: { app: APP_NAME, name: computerName(), version: app.getVersion() },
    onCommand: cmd => runControlCommand(cmd),
    getStatus: async () => { controlStatus = await buildControlStatus(); return controlStatus; },
    onClients: () => { syncPreview(); sendControlState(); pushControlStatus(); },
  });
  if (!r.ok) {
    controlError = r.error;
  } else {
    advertise(controlSettings.port);
    // Things the app is not told about (Beam's phones and mode, NDI connections) are read once a second.
    controlTick = setInterval(() => { if (control.clients().length) { syncPreview(); pushControlStatus(); } }, 1000);
    controlTick.unref?.();
  }
  sendControlState();
  return controlState();
}

async function stopControl() {
  clearInterval(controlTick);
  controlTick = null;
  unadvertise();
  closePreview();
  controlStatus = null;
  await control.stop();
}

ipcMain.handle('control:get', () => controlState());
ipcMain.handle('control:set', async (_e, patch) => {
  const p = patch && typeof patch === 'object' ? patch : {};
  if (typeof p.on === 'boolean') controlSettings.on = p.on;
  if (p.port !== undefined) {
    const port = Number(p.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ...controlState(), error: 'Port is 1024 to 65535' };
    controlSettings.port = port;
  }
  saveSettings();
  return applyControl();
});
// A new key drops every connected controller: each needs the new key.
ipcMain.handle('control:new-key', async () => {
  controlSettings.key = controlProtocol.newKey();
  saveSettings();
  return applyControl();
});

// ---------- updater ----------
function sendStatus(s) {
  send(homeWin, 'updater:status', s);
  send(beamWin, 'updater:status', s);
}
function sendNotice(n) {
  send(homeWin, 'updater:notice', n);
}
async function fetchNotice() {
  const res = await net.fetch(NOTICE_URL, { cache: 'no-store' });
  if (!res.ok) return null;
  const text = await res.text();
  return text.length <= 4000 ? JSON.parse(text) : null;
}

// ---------- app start ----------
app.whenReady().then(() => {
  loadSettings();
  exportSettings();
  if (!app.isPackaged && process.platform === 'darwin' && app.dock) app.dock.setIcon(APP_ICON);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(ALLOWED.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => ALLOWED.has(perm));
  setupUpdater({ app, ipcMain, autoUpdater, sendStatus, sendNotice, fetchNotice, openExternal: url => shell.openExternal(url) });
  ipcMain.handle('beam:check-local-network', () =>
    checkLocalNetwork({ platform: process.platform, packaged: app.isPackaged }));
  ipcMain.handle('beam:open-local-network-settings', () => openLocalNetworkSettings());
  ipcMain.handle('beam:restart-server', event =>
    (beamOriginAllowed(event) ? restartBeamServer() : { ok: false, error: 'Not allowed' }));
  createHomeWindow();
  applyControl();
  const displaysChanged = () => {
    const list = listDisplays();
    send(homeWin, 'launcher:displays', list);
    if (canvasTarget && canvasTarget !== 'window' && canvasTarget !== 'ndi' && canvasTarget !== 'syphon' &&
        !list.some(d => d.id === canvasTarget)) {
      stopCanvasOutput();
    }
    pushControlStatus();
  };
  screen.on('display-added', displaysChanged);
  screen.on('display-removed', displaysChanged);
  app.on('activate', () => { if (!homeWin) createHomeWindow(); });
});

app.on('before-quit', () => {
  beamQuitting = true;
  clearInterval(publishTimer);
  closeOutput(); closeSyphon(); closeNdi(); closePreview();
  remote.stop();
  stopControl();
  stopBeamServer();
});
app.on('window-all-closed', () => app.quit());
