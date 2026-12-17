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

// main window: control the output window and mirror drawing state into it
contextBridge.exposeInMainWorld('output', {
  displays: () => ipcRenderer.invoke('output:displays'),
  open: target => ipcRenderer.invoke('output:open', target),
  close: () => ipcRenderer.invoke('output:close'),
  send: m => ipcRenderer.send('output:msg', m),
  onReady: cb => ipcRenderer.on('output:ready', () => cb()),
  onClosed: cb => ipcRenderer.on('output:closed', () => cb()),
  syphonAvailable: () => ipcRenderer.invoke('syphon:available'),
  syphonStart: () => ipcRenderer.invoke('syphon:start'),
  syphonStop: () => ipcRenderer.invoke('syphon:stop'),
  syphonClients: () => ipcRenderer.invoke('syphon:clients'),
  ndiAvailable: () => ipcRenderer.invoke('ndi:available'),
  ndiStart: opts => ipcRenderer.invoke('ndi:start', opts),
  ndiStop: () => ipcRenderer.invoke('ndi:stop'),
  ndiStatus: () => ipcRenderer.invoke('ndi:status'),
  onDisplays: cb => ipcRenderer.on('output:displays', (_e, d) => cb(d)),
});

// output window: receive the mirrored messages
contextBridge.exposeInMainWorld('outputView', {
  onMessage: cb => ipcRenderer.on('output:msg', (_e, m) => cb(m)),
  ready: () => ipcRenderer.send('output:ready'),
});
