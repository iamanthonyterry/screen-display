const { app, BrowserWindow, session, ipcMain, screen } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const remote = require('./remote-server');
const qrcode = require('qrcode-generator');
const syphon = require('./syphon');
const ndi = require('./ndi');

const ALLOWED = new Set(['media', 'midi', 'midiSysex', 'fullscreen']);

let win;
let outWin = null;
let outTarget = null;
let synWin = null; // offscreen copy of the output page whose frames are published to Syphon
let ndiWin = null; // offscreen copy of the output page whose frames are published to NDI
let viewSize = { w: 1280, h: 720 };
const NDI_SIZES = [[1280, 720], [1920, 1080], [3840, 2160]];
let ndiSize = { w: 1920, h: 1080 }; // NDI output resolution

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 720,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    title: 'Lifepoint Screen Display',
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.js') },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
  });
  win.on('closed', () => { closeOutput(); closeSyphon(); closeNdi(); win = null; });
}

// ---------- output window: a clean mirror of the drawing area on another display ----------
const send = (w, ch, ...a) => { if (w && !w.isDestroyed()) w.webContents.send(ch, ...a); };

function listDisplays() {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: `Display ${i + 1}${d.id === primary ? ' (main)' : ''} — ${d.bounds.width}×${d.bounds.height}`,
  }));
}

function closeOutput() {
  const w = outWin;
  outWin = null; outTarget = null;
  if (w && !w.isDestroyed()) w.destroy();
}

function openOutput(target) {
  closeOutput();
  const base = {
    backgroundColor: '#000000', show: false, autoHideMenuBar: true, title: 'Lifepoint Screen Display Output',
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
    send(win, 'output:closed');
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
  const r = syphon.start('Screen Display');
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

function cleanNdiSize(opts) {
  const w = Math.round(Number(opts && opts.w)), h = Math.round(Number(opts && opts.h));
  return NDI_SIZES.some(([a, b]) => a === w && b === h) ? { w, h } : { w: 1920, h: 1080 };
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

ipcMain.handle('syphon:available', () => syphon.available());
ipcMain.handle('syphon:start', () => openSyphon());
ipcMain.handle('syphon:stop', () => closeSyphon());
ipcMain.handle('syphon:clients', () => syphon.hasClients());

ipcMain.handle('ndi:available', () => ndi.available());
ipcMain.handle('ndi:start', (_e, opts) => openNdi(opts));
ipcMain.handle('ndi:stop', () => closeNdi());
ipcMain.handle('ndi:status', () => ({ ...ndi.status(), width: ndiWin ? ndiSize.w : 0, height: ndiWin ? ndiSize.h : 0 }));

ipcMain.handle('output:displays', () => listDisplays());
ipcMain.handle('output:open', (_e, target) => (typeof target === 'string' ? openOutput(target) : { ok: false, error: 'Bad target' }));
ipcMain.handle('output:close', () => closeOutput());
// main window -> output window (stroke / background / view messages)
ipcMain.on('output:msg', (e, m) => {
  if (!win || e.sender !== win.webContents || !m || typeof m !== 'object') return;
  const v = m.t === 'state' ? m.view : m.t === 'view' ? m : null;
  if (v && v.w > 0 && v.h > 0) { viewSize = { w: v.w, h: v.h }; fitSyphonWindow(); }
  send(outWin, 'output:msg', m);
  send(synWin, 'output:msg', m);
  send(ndiWin, 'output:msg', m);
});
// output window finished loading: the main window replies with a full state snapshot
ipcMain.on('output:ready', e => {
  if (ndiWin && e.sender === ndiWin.webContents) send(ndiWin, 'output:msg', { t: 'ndiFrame' });
  if ((outWin && e.sender === outWin.webContents) || (synWin && e.sender === synWin.webContents) || (ndiWin && e.sender === ndiWin.webContents)) send(win, 'output:ready');
});

function sendStatus(s) {
  if (win && !win.isDestroyed()) win.webContents.send('updater:status', s);
}

function setupUpdater() {
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => sendStatus({ state: 'checking' }));
  autoUpdater.on('update-available', i => sendStatus({ state: 'downloading', version: i.version }));
  autoUpdater.on('update-not-available', () => sendStatus({ state: 'current' }));
  autoUpdater.on('download-progress', p => sendStatus({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => sendStatus({ state: 'ready', version: i.version }));
  autoUpdater.on('error', e => sendStatus({ state: 'error', message: String(e && e.message || e) }));

  ipcMain.handle('updater:version', () => app.getVersion());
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

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(ALLOWED.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => ALLOWED.has(perm));
  setupUpdater();
  createWindow();
  const displaysChanged = () => {
    send(win, 'output:displays', listDisplays());
    if (outTarget && outTarget !== 'window' && !listDisplays().some(d => d.id === outTarget)) closeOutput();
  };
  screen.on('display-added', displaysChanged);
  screen.on('display-removed', displaysChanged);
});

app.on('before-quit', () => { closeOutput(); closeSyphon(); closeNdi(); remote.stop(); });
app.on('window-all-closed', () => app.quit());
