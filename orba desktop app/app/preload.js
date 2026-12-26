const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("orba", {
  login: (email, password) => ipcRenderer.invoke("orba:login", email, password),
  google: () => ipcRenderer.invoke("orba:google"),
  register: () => ipcRenderer.invoke("orba:register"),
  access: () => ipcRenderer.invoke("orba:access"),
  checkout: (plan, interval) => ipcRenderer.invoke("orba:checkout", plan, interval),
  billingPortal: () => ipcRenderer.invoke("orba:billingPortal"),
  me: () => ipcRenderer.invoke("orba:me"),
  logout: () => ipcRenderer.invoke("orba:logout"),
  chat: (messages, conversationId, intelligence) =>
    ipcRenderer.invoke("orba:chat", messages, conversationId, intelligence),
  conversations: () => ipcRenderer.invoke("orba:conversations"),
  conversationSave: (conversation) => ipcRenderer.invoke("orba:conversationSave", conversation),
  conversationPatch: (id, patch) => ipcRenderer.invoke("orba:conversationPatch", id, patch),
  permissions: (conversationId) => ipcRenderer.invoke("orba:permissions", conversationId),
  permissionDecide: (requestId, decision) =>
    ipcRenderer.invoke("orba:permissionDecide", requestId, decision),
  cancelChat: (conversationId) => ipcRenderer.invoke("orba:cancelChat", conversationId),
  onCancellable: (fn) => {
    ipcRenderer.on("orba:cancellable", (_, id) => fn(id));
  },
  runs: (conversationId) => ipcRenderer.invoke("orba:runs", conversationId),
  delivery: (conversationId) => ipcRenderer.invoke("orba:delivery", conversationId),
  registerArtifact: (url) => ipcRenderer.invoke("orba:registerArtifact", url),
  assets: (conversationId) => ipcRenderer.invoke("orba:assets", conversationId),
  workspace: (area) => ipcRenderer.invoke("orba:workspace", area),
  save: (id) => ipcRenderer.invoke("orba:save", id),
  bridgeStatus: () => ipcRenderer.invoke("orba:bridgeStatus"),
  bridgeStop: () => ipcRenderer.invoke("orba:bridgeStop"),
  bridgeSetEnabled: (enabled) => ipcRenderer.invoke("orba:bridgeSetEnabled", enabled),
  onBridgeState: (fn) => {
    ipcRenderer.on("orba:bridgestate", (_, state) => fn(state));
  },
  onReset: (fn) => {
    ipcRenderer.on("orba:reset", () => fn());
  },
  onArtifact: (fn) => {
    ipcRenderer.on("orba:artifact", (_, artifact) => fn(artifact));
  },
  onActivity: (fn) => {
    ipcRenderer.on("orba:activity", (_, activity) => fn(activity));
  },
  onSummary: (fn) => {
    ipcRenderer.on("orba:summary", (_, summary) => fn(summary));
  },
  onSkills: (fn) => {
    ipcRenderer.on("orba:skills", (_, skills) => fn(skills));
  },
  onFileChanges: (fn) => {
    ipcRenderer.on("orba:filechanges", (_, changes) => fn(changes));
  },
  onText: (fn) => {
    ipcRenderer.on("orba:text", (_, text) => fn(text));
  },
});
