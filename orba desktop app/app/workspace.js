"use strict";
const {BrowserWindow, dialog, session, shell} = require("electron");
const path = require("node:path");
const fs = require("node:fs");

// No bridge preload. The authenticated web application only gets ordinary
// browser APIs. Existing desktop IPC remains restricted to the file UI.
function openWorkspace(origin, partition) {
  const trusted = value => {
    try {
      const url = new URL(value);
      return url.origin === origin && !url.username && !url.password;
    } catch { return false; }
  };
  const win = new BrowserWindow({
    title: "OrbaAgent",
    icon: path.join(__dirname, "orba-mark-180.png"),
    width: 1400, height: 920, minWidth: 520, minHeight: 540,
    backgroundColor: "#111216", show: false, autoHideMenuBar: true,
    webPreferences: {
      partition, preload: path.join(__dirname, "workspace-preload.js"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, backgroundThrottling: false,
    },
  });
  const contents = win.webContents;
  const profile = session.fromPartition(partition);
  profile.setPermissionRequestHandler((sender, permission, respond, details) => {
    const sound = details.mediaTypes?.length === 1 && details.mediaTypes[0] === "audio";
    if (sender !== contents || !trusted(sender.getURL()) || !details.isMainFrame ||
        !trusted(details.requestingUrl) || permission !== "media" || !sound) return respond(false);
    dialog.showMessageBox(win, {
      type:"question", buttons:["Cancel","Allow microphone"], defaultId:0, cancelId:0,
      title:"OrbaAgent", message:"Allow the Orba workspace to use your microphone for this request?",
    }).then(({response}) => respond(response === 1 && !contents.isDestroyed() &&
      trusted(contents.getURL())), () => respond(false));
  });
  const follow = (event, url) => {
    if (trusted(url)) return;
    event.preventDefault();
    try {
      const destination = new URL(url);
      const from = new URL(contents.getURL());
      if (from.origin === origin && from.pathname === "/app/integrations/marketplace" &&
          destination.origin === "https://connect.composio.dev" &&
          !destination.username && !destination.password)
        shell.openExternal(destination.href).catch(() => {});
    } catch {}
  };
  contents.setWindowOpenHandler(() => ({ action:"deny" }));
  contents.on("will-navigate",follow);
  contents.on("will-redirect",follow);
  const css = fs.readFileSync(path.join(__dirname,"workspace.css"),"utf8");
  contents.on("dom-ready",() => {
    if (trusted(contents.getURL())) contents.insertCSS(css).catch(()=>{});
  });
  contents.on("page-title-updated", event => event.preventDefault());
  win.on("page-title-updated", event => event.preventDefault());
  win.once("ready-to-show", () => { if (!win.isDestroyed()) win.show(); });
  win.on("app-command", (_,command) => {
    const history = contents.navigationHistory;
    if (command==="browser-backward" && history.canGoBack()) history.goBack();
    if (command==="browser-forward" && history.canGoForward()) history.goForward();
  });
  return win.loadURL(origin + "/app");
}
module.exports = {openWorkspace};
