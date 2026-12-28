// Output windows: a display or window, NDI, and Syphon. Each mirrors the drawing page's messages.
const { BrowserWindow, screen } = require('electron');
const path = require('path');
const syphon = require('../syphon');

const NDI_SIZES = { '720': [1280, 720], '1080': [1920, 1080], '4k': [3840, 2160] };
const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'output.html'); // the 1.x output page, as it is

function createOutputs({ onReadyWanted, onChange }) {
  const wins = { display: null, ndi: null, syphon: null };
  const want = { display: '', ndi: false, syphon: false };
  const error = { display: '', ndi: '', syphon: '' };
  let view = { w: 1920, h: 1080 }, ndiStatus = null;

  const alive = w => w && !w.isDestroyed();
  const send = (w, ...a) => { if (alive(w)) w.webContents.send(...a); };
  const close = kind => {
    const w = wins[kind];
    wins[kind] = null;
    if (kind === 'syphon') syphon.stop();
    if (kind === 'ndi') ndiStatus = null;
    if (alive(w)) w.destroy();
  };
  const make = (options, preload = path.join(ROOT, 'preload.js')) => {
    const { webPreferences, ...rest } = options;
    const w = new BrowserWindow({
      backgroundColor: '#000000', show: false, autoHideMenuBar: true, title: 'Screen Display Output', ...rest,
      webPreferences: { contextIsolation: true, sandbox: true, preload, ...webPreferences },
    });
    w.on('page-title-updated', e => e.preventDefault());
    w.setMenuBarVisibility(false);
    return w;
  };

  function openDisplay(target) {
    close('display');
    want.display = ''; error.display = '';
    if (!target) return;
    let w;
    if (target === 'window') w = make({ width: 640, height: 360, useContentSize: true });
    else {
      const d = screen.getAllDisplays().find(d => String(d.id) === target);
      if (!d) { error.display = 'Display not found'; return; }
      w = make({ ...d.bounds, frame: false, skipTaskbar: true, resizable: false });
    }
    wins.display = w; want.display = target;
    w.loadFile(PAGE);
    w.once('ready-to-show', () => {
      if (!alive(w)) return;
      w.show();
      if (target === 'window') return;
      w.setAlwaysOnTop(true, 'screen-saver');
      if (process.platform === 'darwin') w.setSimpleFullScreen(true); else w.setFullScreen(true);
    });
    w.webContents.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'Escape') w.close(); });
    w.on('closed', () => { if (wins.display === w) { wins.display = null; want.display = ''; onChange(); } });
  }

  function openNdi(name, size) {
    close('ndi');
    want.ndi = true; error.ndi = '';
    const [width, height] = NDI_SIZES[size] || NDI_SIZES['1080'];
    const w = wins.ndi = make({
      width, height, useContentSize: true, transparent: true, hasShadow: false, backgroundColor: '#00000000',
      webPreferences: {
        sandbox: false, offscreen: true, backgroundThrottling: false,
        additionalArguments: [`--sd-width=${width}`, `--sd-height=${height}`, `--sd-name=${name}`],
      },
    }, path.join(__dirname, 'mixer-preload.js'));
    w.webContents.setFrameRate(30);
    w.loadFile(PAGE);
  }

  // Syphon renders the output page at the drawing area's own size and hands over each painted frame.
  function fitSyphon() {
    const w = wins.syphon;
    if (!alive(w)) return;
    const clamp = v => Math.min(4096, Math.max(16, Math.round(v)));
    const [cw, ch] = w.getContentSize();
    if (cw !== clamp(view.w) || ch !== clamp(view.h)) w.setContentSize(clamp(view.w), clamp(view.h));
  }

  function openSyphon(name) {
    close('syphon');
    want.syphon = false; error.syphon = '';
    const r = syphon.start(name);
    if (!r.ok) { error.syphon = r.error; return; }
    want.syphon = true;
    const w = wins.syphon = make({ width: view.w, height: view.h, useContentSize: true, webPreferences: { offscreen: true } });
    w.webContents.setFrameRate(30);
    w.webContents.on('paint', (_e, _dirty, image) => {
      const { width, height } = image.getSize();
      syphon.publish(image.toBitmap(), width, height);
    });
    fitSyphon();
    w.loadFile(PAGE);
  }

  return {
    openDisplay, openNdi, openSyphon,
    stopNdi() { close('ndi'); want.ndi = false; error.ndi = ''; },
    stopSyphon() { close('syphon'); want.syphon = false; error.syphon = ''; },
    // A message from the drawing page, for every output.
    message(m) {
      const v = m.t === 'state' ? m.view : m.t === 'view' ? m : null;
      if (v && v.w > 0 && v.h > 0) { view = { w: v.w, h: v.h }; fitSyphon(); }
      for (const w of Object.values(wins)) send(w, 'output:msg', m);
    },
    ready(sender) {
      const kind = Object.keys(wins).find(k => alive(wins[k]) && wins[k].webContents === sender);
      if (!kind) return;
      if (kind === 'ndi') send(wins.ndi, 'output:msg', { t: 'ndiFrame' });
      onReadyWanted();
    },
    mixerStatus(sender, s) {
      if (!alive(wins.ndi) || sender !== wins.ndi.webContents) return;
      if (s.error) { close('ndi'); want.ndi = false; error.ndi = s.error; } else ndiStatus = s;
      onChange();
    },
    displaysChanged() {
      if (want.display && want.display !== 'window' && !screen.getAllDisplays().some(d => String(d.id) === want.display)) openDisplay('');
      onChange();
    },
    status() {
      const primary = screen.getPrimaryDisplay().id;
      return {
        ...want, error: { ...error }, ndiStatus,
        displays: screen.getAllDisplays().map((d, i) => ({ id: String(d.id), label: `Display ${i + 1}${d.id === primary ? ' (main)' : ''}: ${d.bounds.width}×${d.bounds.height}` })),
      };
    },
    closeAll() { for (const k of Object.keys(wins)) close(k); },
  };
}

module.exports = { createOutputs, NDI_SIZES };
