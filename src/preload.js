// Preload bridge. Bundled by esbuild into dist/preload.js because sandboxed
// preloads can only require('electron').
'use strict';

// SmartSpectra's own bridge (exposes window.__smartspectraBridge for the renderer SDK).
require('@smartspectra/node-sdk/preload');

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fanPulse', {
  config: () => ipcRenderer.invoke('fp:config'),
  setConsent: (value) => ipcRenderer.invoke('fp:consent', !!value),
  schedule: (sport, teamId) => ipcRenderer.invoke('fp:schedule', sport, teamId),
  scoreboard: (sport, yyyymmdd) => ipcRenderer.invoke('fp:scoreboard', sport, yyyymmdd),
  summary: (sport, eventId) => ipcRenderer.invoke('fp:summary', sport, eventId),
  saveSession: (id, data) => ipcRenderer.invoke('fp:session-save', id, data),
  listSessions: () => ipcRenderer.invoke('fp:session-list'),
  loadSession: (id) => ipcRenderer.invoke('fp:session-load', id),
  deleteSession: (id) => ipcRenderer.invoke('fp:session-delete', id),
  dataFolder: () => ipcRenderer.invoke('fp:data-folder'),
  savePng: (dataUrl, name) => ipcRenderer.invoke('fp:save-png', dataUrl, name),
});
