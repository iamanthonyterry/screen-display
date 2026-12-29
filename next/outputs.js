// The mixer window (hidden, see mixer/preload.js) and the display window it draws into.
const { BrowserWindow, screen } = require('electron');
const path = require('path');

const NDI_SIZES = { '720': [1280, 720], '1080': [1920, 1080], '4k': [3840, 2160] };

// config(): the saved side of what the mixer needs. The rest (which outputs are on) lives here.
function createOutputs({ config, initial, onWant, onOpened, onReady, onStatus, onSignal, onBeam }) {
  // A chosen screen stays chosen while it is unplugged, and comes back with it.
  const want = { display: '', ndi: false, syphon: false, ...initial };
  const mac = process.platform === 'darwin'; // Syphon exists only there
  if (!mac) want.syphon = false;
  const present = () => want.display === 'window' || screen.getAllDisplays().some(d => String(d.id) === want.display);
  let mixer = null, output = null, status = { sources: {}, errors: {}, ndi: null }, ndiSources = [], error = '', closing = false, crashes = 0, lastCrash = 0, seen = '';

  const name = () => config().name;
  const send = (channel, ...a) => { if (mixer && !mixer.isDestroyed()) mixer.webContents.send(channel, ...a); };
  function push() {
    const c = config();
    send('mixer:config', {
      ...c,
      outputs: {
        display: present() ? want.display : '',
        ndi: want.ndi ? { name: name(), size: c.ndiSize } : null,
        syphon: want.syphon ? { name: name() } : null,
      },
    });
  }

  const report = () => {
    const next = JSON.stringify(api.status());
    if (next !== seen) { seen = next; onStatus(); }
  };

  function start() {
    const w = mixer = new BrowserWindow({
      show: false, title: 'Screen Display Mixer',
      webPreferences: { contextIsolation: true, sandbox: false, backgroundThrottling: false, preload: path.join(__dirname, 'mixer', 'preload.js') },
    });
    w.webContents.on('console-message', e => { if (e.level === 'error') console.error('mixer:', e.message); });
    w.webContents.setWindowOpenHandler(({ url, frameName }) => {
      const target = frameName.replace(/^sd-output:/, '');
      if (url !== 'about:blank' || target === frameName) return { action: 'deny' };
      const d = target === 'window' ? null : screen.getAllDisplays().find(d => String(d.id) === target);
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          // the same settings as the mixer, or the window gets its own process and cannot be drawn into
          webPreferences: { contextIsolation: true, sandbox: false, backgroundThrottling: false },
          show: true, backgroundColor: '#000000', autoHideMenuBar: true, title: 'Screen Display Output', useContentSize: true,
          ...(d ? { ...d.bounds, frame: false, skipTaskbar: true, resizable: false } : { width: 640, height: 360 }),
        },
      };
    });
    w.webContents.on('did-create-window', (child, { frameName }) => {
      output = child;
      onOpened();
      child.setMenuBarVisibility(false);
      child.on('page-title-updated', e => e.preventDefault());
      if (frameName !== 'sd-output:window') {
        child.setAlwaysOnTop(true, 'screen-saver');
        if (process.platform === 'darwin') child.setSimpleFullScreen(true); else child.setFullScreen(true);
      }
      child.webContents.on('before-input-event', (_e, input) => { if (input.type === 'keyDown' && input.key === 'Escape') child.close(); });
      // Closed by the operator: turn the output off, or the mixer would open it again.
      child.on('closed', () => { if (output === child) { output = null; if (!closing && present() && 'sd-output:' + want.display === frameName) { want.display = ''; onWant({ ...want }); push(); report(); } } });
    });
    // A mixer that dies takes every output with it, so it is started again (a few times).
    w.webContents.on('render-process-gone', (_e, details) => {
      if (closing) return;
      console.error('mixer stopped:', details.reason);
      const dead = output;
      output = null; // or closing it would read as the operator turning the screen off
      dead?.destroy(); w.destroy();
      crashes = Date.now() - lastCrash > 300000 ? 1 : crashes + 1; // three in a row, not three per service
      lastCrash = Date.now();
      if (crashes <= 3) start(); else { error = 'The video mixer stopped. Restart the app.'; report(); }
    });
    w.loadFile(path.join(__dirname, 'mixer', 'mixer.html'));
  }

  const api = {
    push,
    set(kind, value) {
      if (kind === 'display') {
        const known = value === 'window' || screen.getAllDisplays().some(d => String(d.id) === value);
        want.display = known ? value : '';
        error = value && !known ? 'Display not found' : '';
      } else if (kind === 'ndi' || (kind === 'syphon' && mac)) want[kind] = !!value;
      onWant({ ...want });
      push();
    },
    ink: m => send('mixer:ink', m),
    signal: m => send('mixer:signal', m),
    beam: m => send('mixer:beam', m),
    fromMixer(sender, channel, payload) {
      if (!mixer || mixer.isDestroyed() || sender !== mixer.webContents) return;
      if (channel === 'mixer:ready') { push(); onReady(); }
      else if (channel === 'mixer:signal') onSignal(payload);
      else if (channel === 'mixer:beam') onBeam(payload);
      else if (channel === 'mixer:ndi-sources') { ndiSources = payload; report(); }
      else if (channel === 'mixer:status') {
        if (payload.fatal) error = payload.fatal; else status = payload;
        report();
      }
    },
    displaysChanged() {
      push();
      report();
    },
    status() {
      const primary = screen.getPrimaryDisplay().id;
      return {
        ...want, missing: !!want.display && !present(), ndiStatus: want.ndi ? status.ndi : null, sources: status.sources, ndiSources, phones: status.phones || {}, sheet: status.sheet || [],
        errors: [error, ...Object.values(status.errors || {})].filter(Boolean),
        displays: screen.getAllDisplays().map((d, i) => ({ id: String(d.id), label: `Display ${i + 1}${d.id === primary ? ' (main)' : ''}: ${d.bounds.width}×${d.bounds.height}` })),
      };
    },
    closeAll() { closing = true; output?.destroy(); mixer?.destroy(); output = mixer = null; },
  };
  start();
  return api;
}

module.exports = { createOutputs, NDI_SIZES };
