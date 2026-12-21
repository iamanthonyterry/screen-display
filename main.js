const { app, BrowserWindow, session, ipcMain, screen, dialog, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const remote = require('./remote-server');
const qrcode = require('qrcode-generator');
const syphon = require('./syphon');
const ndi = require('./ndi');
const { checkLocalNetwork, SETTINGS_URL } = require('./beam/electron/local-network.cjs');
const { restartServer: restartBeamProcess } = require('./beam/electron/server-lifecycle.cjs');

const ALLOWED = new Set(['media', 'midi', 'midiSysex', 'fullscreen']);
const ROOT = __dirname;
const BEAM_DIR = path.join(__dirname, 'beam');
const BEAM_HTTP_PORT = Number(process.env.PORT_HTTP || 8080);
const BEAM_CONSOLE_URL = `http://127.0.0.1:${BEAM_HTTP_PORT}/console`;
const NDI_SIZES = { '720': { w: 1280, h: 720 }, '1080': { w: 1920, h: 1080 }, '4k': { w: 3840, h: 2160 } };
const HEADLESS = process.argv.includes('--hidden');
const APP_NAME = 'Lifepoint Screen Display';
const APP_ICON = path.join(__dirname, 'build', 'icon.png');

// Use the product name and icon also when the app runs from source (npm start).
app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('com.screendisplay.app');

let homeWin = null;
let canvasWin = null; // the Canvas app (was Screen Display): drawing, MIDI, remote, output source
let beamWin = null; // the Beam dashboard, served by the Beam server on 127.0.0.1:8080
let dashboardWin = null; // the Dashboard app: live status of the apps and outputs
let beamServer = null;
let beamOpening = null; // promise while the Beam server and window start
let beamQuitting = false;
let beamServerError = '';

let outWin = null;
let outTarget = null;
let synWin = null; // offscreen copy of the output page whose frames are published to Syphon
let ndiWin = null; // offscreen copy of the output page whose frames are published to NDI
let viewSize = { w: 1280, h: 720 };
let ndiSizeKey = '1080'; // shared NDI size for Canvas and Beam
let canvasTarget = ''; // '', 'window', a display id, 'ndi' or 'syphon'
let canvasNote = '';
let canvasError = '';
let publishTimer = null;

const send = (w, ch, ...a) => { if (w && !w.isDestroyed()) w.webContents.send(ch, ...a); };
const isLocalBeam = url => url === `http://127.0.0.1:${BEAM_HTTP_PORT}` ||
  url.startsWith(`http://127.0.0.1:${BEAM_HTTP_PORT}/`) ||
  url === `http://localhost:${BEAM_HTTP_PORT}` ||
  url.startsWith(`http://localhost:${BEAM_HTTP_PORT}/`);

// ---------- saved launcher settings ----------
function settingsFile() { return path.join(app.getPath('userData'), 'launcher.json'); }
function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (saved && NDI_SIZES[saved.ndiSize]) ndiSizeKey = saved.ndiSize;
  } catch { /* first run */ }
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ ndiSize: ndiSizeKey }, null, 2));
  } catch { /* settings still work for this run */ }
}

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

// ---------- Dashboard window ----------
function createDashboardWindow() {
  if (dashboardWin) {
    if (dashboardWin.isMinimized()) dashboardWin.restore();
    dashboardWin.show();
    dashboardWin.focus();
    return dashboardWin;
  }
  dashboardWin = new BrowserWindow({
    width: 820,
    height: 680,
    minWidth: 560,
    minHeight: 460,
    show: !HEADLESS,
    backgroundColor: '#0b0d10',
    autoHideMenuBar: true,
    title: `${APP_NAME} — Dashboard`,
    icon: APP_ICON,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js') },
  });
  dashboardWin.setMenuBarVisibility(false);
  dashboardWin.loadFile(path.join(__dirname, 'dashboard.html'));
  dashboardWin.on('closed', () => {
    dashboardWin = null;
    sendState();
  });
  return dashboardWin;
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
  return { canvas: Boolean(canvasWin), beam: Boolean(beamWin), dashboard: Boolean(dashboardWin), beamAvailable: support.ok, beamReason: support.reason };
}
function sendState() {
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
    closeOutput(); closeSyphon(); closeNdi();
    canvasWin = null;
    sendState();
  });
  sendState();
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

async function setCanvasOutput(target) {
  if (!canvasWin) return { ok: false, error: 'Open Canvas first' };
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
ipcMain.handle('updater:version', () => app.getVersion());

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
});
// An output window finished loading: Canvas replies with a full state snapshot.
ipcMain.on('output:ready', e => {
  if (ndiWin && e.sender === ndiWin.webContents) send(ndiWin, 'output:msg', { t: 'ndiFrame' });
  if ((outWin && e.sender === outWin.webContents) || (synWin && e.sender === synWin.webContents) || (ndiWin && e.sender === ndiWin.webContents)) {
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
    if (await beamServerIsUp()) return true;
    if (!beamServer) return false;
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

function startBeamServer() {
  beamServerError = '';
  const child = spawn(process.execPath, [path.join(BEAM_DIR, 'server.mjs')], {
    cwd: app.getPath('userData'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BEAM_CERT_DIR: beamCertDir() },
    stdio: ['ignore', 'pipe', 'pipe'],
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
    // The Beam window needs the server. Start it again after a short wait.
    if (!beamQuitting && beamWin) {
      console.error('[beam] restarting server in 1000 ms');
      setTimeout(async () => {
        if (beamQuitting || beamServer) return;
        if (await beamServerIsUp()) return;
        startBeamServer();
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
    sendState();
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

async function openBeamWindow() {
  if (beamWin) { createBeamWindow(); return { ok: true }; }
  const support = beamSupport();
  if (!support.ok) return { ok: false, error: support.reason };
  if (!beamOpening) {
    beamOpening = (async () => {
      const r = await ensureBeamServer();
      if (!r.ok) {
        if (process.platform !== 'win32') dialog.showErrorBox('Lifepoint Screen Display — Beam', r.error);
        return r;
      }
      createBeamWindow();
      sendState();
      return { ok: true };
    })().finally(() => { beamOpening = null; });
  }
  return beamOpening;
}

// Main process -> Beam server API (outputs and status). Beam only listens on localhost.
function beamApi(method, pathname) {
  return new Promise(resolve => {
    const body = method === 'POST' ? '{}' : '';
    const req = http.request({
      host: '127.0.0.1', port: BEAM_HTTP_PORT, path: pathname, method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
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
ipcMain.handle('launcher:open-dashboard', () => { createDashboardWindow(); return launcherState(); });
ipcMain.handle('launcher:close-dashboard', () => new Promise(resolve => {
  if (!dashboardWin) return resolve(launcherState());
  dashboardWin.once('closed', () => resolve(launcherState()));
  dashboardWin.close();
}));
ipcMain.handle('launcher:displays', () => listDisplays());
ipcMain.handle('launcher:status', () => getStatus());
ipcMain.handle('launcher:set-canvas-output', (_e, target) => setCanvasOutput(target));
ipcMain.handle('launcher:set-ndi-size', async (_e, key) => {
  if (!NDI_SIZES[key]) return { ok: false, error: 'Bad NDI size' };
  ndiSizeKey = key;
  saveSettings();
  send(beamWin, 'beam:ndi-size', ndiSizeKey);
  if (canvasTarget === 'ndi') {
    stopCanvasOutput();
    await setCanvasOutput('ndi');
  }
  return { ok: true, ndiSize: ndiSizeKey };
});
ipcMain.handle('launcher:set-beam-output', async (_e, kind, on) => {
  if (kind !== 'ndi' && kind !== 'syphon') return { ok: false, error: 'Unknown output' };
  if (!beamWin) return { ok: false, error: 'Open Beam first' };
  const r = await beamApi('POST', `/api/${kind}/${on ? 'start' : 'stop'}`);
  if (r && r.error === 'locked') return { ok: false, error: 'Unlock the Beam window first' };
  return r;
});

// ---------- updater ----------
function sendStatus(s) {
  send(homeWin, 'updater:status', s);
  send(beamWin, 'updater:status', s);
}

function setupUpdater() {
  let currentStatus = null;
  const publish = s => { currentStatus = s; sendStatus(s); };
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => publish({ state: 'checking' }));
  autoUpdater.on('update-available', i => publish({ state: 'downloading', version: i.version }));
  autoUpdater.on('update-not-available', () => publish({ state: 'current' }));
  autoUpdater.on('download-progress', p => publish({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => publish({ state: 'ready', version: i.version }));
  autoUpdater.on('error', e => publish({ state: 'error', message: String(e && e.message || e) }));

  ipcMain.handle('updater:status', () => currentStatus);
  ipcMain.handle('updater:check', () => {
    if (!app.isPackaged) return sendStatus({ state: 'dev' });
    autoUpdater.checkForUpdates().catch(() => {});
  });
  ipcMain.handle('updater:install', () => autoUpdater.quitAndInstall());

  if (app.isPackaged) {
    setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 5000);
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 4 * 60 * 60 * 1000);
  }
}

// ---------- app start ----------
app.whenReady().then(() => {
  loadSettings();
  if (!app.isPackaged && process.platform === 'darwin' && app.dock) app.dock.setIcon(APP_ICON);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(ALLOWED.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => ALLOWED.has(perm));
  setupUpdater();
  ipcMain.handle('beam:check-local-network', () =>
    checkLocalNetwork({ platform: process.platform, packaged: app.isPackaged }));
  ipcMain.handle('beam:open-local-network-settings', () => openLocalNetworkSettings());
  ipcMain.handle('beam:restart-server', event =>
    (beamOriginAllowed(event) ? restartBeamServer() : { ok: false, error: 'Not allowed' }));
  createHomeWindow();
  const displaysChanged = () => {
    const list = listDisplays();
    send(homeWin, 'launcher:displays', list);
    if (canvasTarget && canvasTarget !== 'window' && canvasTarget !== 'ndi' && canvasTarget !== 'syphon' &&
        !list.some(d => d.id === canvasTarget)) {
      stopCanvasOutput();
    }
  };
  screen.on('display-added', displaysChanged);
  screen.on('display-removed', displaysChanged);
  app.on('activate', () => { if (!homeWin) createHomeWindow(); });
});

app.on('before-quit', () => {
  beamQuitting = true;
  clearInterval(publishTimer);
  closeOutput(); closeSyphon(); closeNdi();
  remote.stop();
  stopBeamServer();
});
app.on('window-all-closed', () => app.quit());
