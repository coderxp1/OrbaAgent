const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('orba', {
  login: (email, password) => ipcRenderer.invoke('orba:login', email, password),
  google: () => ipcRenderer.invoke('orba:google'),
  register: () => ipcRenderer.invoke('orba:register'),
  access: () => ipcRenderer.invoke('orba:access'),
  checkout: (plan, interval) => ipcRenderer.invoke('orba:checkout', plan, interval),
  billingPortal: () => ipcRenderer.invoke('orba:billingPortal'),
  me: () => ipcRenderer.invoke('orba:me'),
  logout: () => ipcRenderer.invoke('orba:logout'),
  chat: (messages, conversationId) => ipcRenderer.invoke('orba:chat', messages, conversationId),
  workspace: area => ipcRenderer.invoke('orba:workspace', area),
  save: id => ipcRenderer.invoke('orba:save', id),
  onReset: fn => { ipcRenderer.on('orba:reset', () => fn()); },
  onArtifact: fn => { ipcRenderer.on('orba:artifact', (_, artifact) => fn(artifact)); },
  onActivity: fn => { ipcRenderer.on('orba:activity', (_, activity) => fn(activity)); },
  onText: fn => { ipcRenderer.on('orba:text', (_, text) => fn(text)); },
});
