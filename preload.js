const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('updater', {
  version: () => ipcRenderer.invoke('updater:version'),
  check: () => ipcRenderer.invoke('updater:check'),
  install: () => ipcRenderer.invoke('updater:install'),
  onStatus: cb => ipcRenderer.on('updater:status', (_e, s) => cb(s)),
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
  openDashboard: () => ipcRenderer.invoke('launcher:open-dashboard'),
  closeDashboard: () => ipcRenderer.invoke('launcher:close-dashboard'),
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

// output window: receive the mirrored messages
contextBridge.exposeInMainWorld('outputView', {
  onMessage: cb => ipcRenderer.on('output:msg', (_e, m) => cb(m)),
  ready: () => ipcRenderer.send('output:ready'),
});
