const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('updater', {
  version: () => ipcRenderer.invoke('updater:version'),
  check: () => ipcRenderer.invoke('updater:check'),
  install: () => ipcRenderer.invoke('updater:install'),
  onStatus: cb => ipcRenderer.on('updater:status', (_e, s) => cb(s)),
  notice: () => ipcRenderer.invoke('updater:notice'),
  openNotice: () => ipcRenderer.invoke('updater:open-notice'),
  onNotice: cb => ipcRenderer.on('updater:notice', (_e, n) => cb(n)),
});

// Canvas window: copy its settings into the export 2.0 imports (settings-export.js)
contextBridge.exposeInMainWorld('settingsExport', {
  canvas: raw => ipcRenderer.send('settings:canvas', raw),
});

contextBridge.exposeInMainWorld('remote', {
  start: opts => ipcRenderer.invoke('remote:start', opts),
  stop: () => ipcRenderer.invoke('remote:stop'),
  qr: text => ipcRenderer.invoke('remote:qr', text),
});

// home page: open Canvas and Beam, and control the shared outputs
contextBridge.exposeInMainWorld('launcher', {
  state: () => ipcRenderer.invoke('launcher:state'),
  openCanvas: () => ipcRenderer.invoke('launcher:open-canvas'),
  closeCanvas: () => ipcRenderer.invoke('launcher:close-canvas'),
  openBeam: () => ipcRenderer.invoke('launcher:open-beam'),
  closeBeam: () => ipcRenderer.invoke('launcher:close-beam'),
  displays: () => ipcRenderer.invoke('launcher:displays'),
  status: () => ipcRenderer.invoke('launcher:status'),
  setCanvasOutput: target => ipcRenderer.invoke('launcher:set-canvas-output', target),
  setBeamOutput: (kind, on) => ipcRenderer.invoke('launcher:set-beam-output', kind, on),
  setNdiSize: key => ipcRenderer.invoke('launcher:set-ndi-size', key),
  onState: cb => ipcRenderer.on('launcher:state', (_e, s) => cb(s)),
  onDisplays: cb => ipcRenderer.on('launcher:displays', (_e, d) => cb(d)),
});

// Canvas window: mirror drawing state into the output windows managed by main
contextBridge.exposeInMainWorld('output', {
  send: m => ipcRenderer.send('output:msg', m),
  onReady: cb => ipcRenderer.on('output:ready', () => cb()),
  onClosed: cb => ipcRenderer.on('output:closed', () => cb()),
});

// Canvas window: answer Canopy's commands and report what Canopy shows (control-server.js)
contextBridge.exposeInMainWorld('canvasControl', {
  ready: () => ipcRenderer.send('control:canvas-ready'),
  onCommand: cb => ipcRenderer.on('control:cmd', (_e, id, cmd) => cb(id, cmd)),
  result: (id, r) => ipcRenderer.send('control:canvas-result', id, r),
  report: state => ipcRenderer.send('control:canvas-state', state),
  event: (name, detail) => ipcRenderer.send('control:canvas-event', name, detail),
});

// home page: let Canopy control this app
contextBridge.exposeInMainWorld('controlSettings', {
  get: () => ipcRenderer.invoke('control:get'),
  set: patch => ipcRenderer.invoke('control:set', patch),
  newKey: () => ipcRenderer.invoke('control:new-key'),
  onState: cb => ipcRenderer.on('control:state', (_e, s) => cb(s)),
});

// output window: receive the mirrored messages
contextBridge.exposeInMainWorld('outputView', {
  onMessage: cb => ipcRenderer.on('output:msg', (_e, m) => cb(m)),
  ready: () => ipcRenderer.send('output:ready'),
});
