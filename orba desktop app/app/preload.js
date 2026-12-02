const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('orba', {
  login: (email, password) => ipcRenderer.invoke('orba:login', email, password),
  me: () => ipcRenderer.invoke('orba:me'),
  logout: () => ipcRenderer.invoke('orba:logout'),
  chat: (messages, conversationId) => ipcRenderer.invoke('orba:chat', messages, conversationId),
  workspace: area => ipcRenderer.invoke('orba:workspace', area),
  save: id => ipcRenderer.invoke('orba:save', id),
  onReset: fn => { ipcRenderer.on('orba:reset', () => fn()); },
  onArtifact: fn => { ipcRenderer.on('orba:artifact', (_, artifact) => fn(artifact)); },
  onText: fn => { ipcRenderer.on('orba:text', (_, text) => fn(text)); },
});
