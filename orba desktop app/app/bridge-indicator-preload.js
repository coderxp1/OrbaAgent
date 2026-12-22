const { contextBridge, ipcRenderer } = require("electron");
// The mini-indicator can do exactly one thing: ask main to stop.
// Its channel is validated in bridge-electron.js by webContents
// identity; no other capability is exposed to this window.
contextBridge.exposeInMainWorld("orbaBridgeMini", {
  stop: () => ipcRenderer.send("orba-bridge:mini-stop"),
  onState: (fn) => {
    ipcRenderer.on("orba-bridge:mini-state", (_, state) => fn(state));
  },
});
