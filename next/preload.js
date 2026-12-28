const { contextBridge, ipcRenderer } = require('electron');

const call = channel => (...args) => ipcRenderer.invoke(channel, ...args);
contextBridge.exposeInMainWorld('show', {
  state: call('state'),
  saveProfile: call('profile:save'),
  chooseLogo: call('profile:logo'),
  exportProfile: call('profile:export'),
  importProfile: call('profile:import'),
  canvasSettings: call('canvas:settings'),
  setCanvas: call('canvas:set'),
  outputs: call('outputs:state'),
  setOutput: call('outputs:set'),
  mirror: m => ipcRenderer.send('canvas:msg', m),
  onOutputsReady: cb => ipcRenderer.on('outputs:ready', () => cb()),
  onOutputsChanged: cb => ipcRenderer.on('outputs:changed', (_e, s) => cb(s)),
  remoteStart: call('remote:start'),
  remoteStop: call('remote:stop'),
  remoteQr: call('remote:qr'),
});
