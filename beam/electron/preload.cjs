'use strict';

// Small bridge for the dashboard. The phone pages and output windows do not use
// this API.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('beamNative', {
  checkLocalNetwork: () => ipcRenderer.invoke('beam:check-local-network'),
  openLocalNetworkSettings: () => ipcRenderer.invoke('beam:open-local-network-settings'),
  restartServer: () => ipcRenderer.invoke('beam:restart-server'),
  output: {
    onNdiSize: (callback) => {
      ipcRenderer.on('beam:ndi-size', (_event, key) => callback(key));
    },
  },
  updater: {
    version: () => ipcRenderer.invoke('updater:version'),
    status: () => ipcRenderer.invoke('updater:status'),
    check: () => ipcRenderer.invoke('updater:check'),
    install: () => ipcRenderer.invoke('updater:install'),
    onStatus: (callback) => {
      ipcRenderer.on('updater:status', (_event, status) => callback(status));
    },
  },
});
