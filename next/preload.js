const { contextBridge, ipcRenderer } = require('electron');

const call = channel => (...args) => ipcRenderer.invoke(channel, ...args);
contextBridge.exposeInMainWorld('show', {
  state: call('state'),
  saveProfile: call('profile:save'),
  chooseLogo: call('profile:logo'),
  exportProfile: call('profile:export'),
  importProfile: call('profile:import'),
});
