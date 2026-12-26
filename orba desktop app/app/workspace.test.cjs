const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const origin = "http://127.0.0.1:41731";

async function open() {
  let win, permission;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super(); win = this; this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: handler => { this.open = handler; },
        getURL: () => this.url, isDestroyed: () => false,
      });
    }
    loadURL(url) { this.url = url; }
  }
  const electron = {
    BrowserWindow, session: {fromPartition(name) {
      assert.equal(name,"owner");
      return { setPermissionRequestHandler(handler) { permission = handler; } };
    }},
    dialog: { showMessageBox: async () => ({response:1}) },
  };
  const ctx = {module:{}, __dirname, URL, require: id => id === "electron" ? electron : require(id)};
  vm.runInNewContext(readFileSync(path.join(__dirname,"workspace.js"),"utf8"),ctx);
  await ctx.module.exports.openWorkspace(origin,"owner");
  return {win, permission};
}

test("Authenticated workspace uses the shared chat and no privileged preload", async () => {
  const {win} = await open();
  assert.equal(win.url,origin+"/app");
  const prefs=win.options.webPreferences;
  assert.equal(prefs.partition,"owner");
  assert.equal(prefs.nodeIntegration,false);
  assert.equal(prefs.sandbox,true);
  assert.equal(prefs.contextIsolation,true);
  assert.equal(prefs.webSecurity,true);
  assert.equal(prefs.webviewTag,false);
  assert.equal(path.basename(prefs.preload),"workspace-preload.js");
  assert.doesNotMatch(readFileSync(prefs.preload,"utf8"),/ipcRenderer|contextBridge|require\(/);
  assert.equal(win.open().action,"deny");
});

test("Main-frame links and redirects stay on the desktop workspace origin", async () => {
  const {win}=await open();
  for (const event of ["will-navigate","will-redirect"]) {
    for (const target of [origin+"/app/projects", origin+"/app/settings/skills", "https://example.net", "file:///x", "http://user@127.0.0.1:41731/", "http://127.0.0.1:41732/","javascript:alert(1)"]) {
      let prevented=false;
      win.webContents.emit(event, {preventDefault(){ prevented=true; }},target);
      assert.equal(prevented,!target.startsWith(origin+"/"),target);
    }
  }
});

test("Only a top-level trusted workspace may prompt for audio", async () => {
  const {win,permission}=await open();
  const ask=(type,details)=>new Promise(resolve=>permission(win.webContents,type,resolve,{
    requestingUrl:origin+"/app", isMainFrame:true, mediaTypes:["audio"], ...details
  }));
  assert.equal(await ask("media"),true);
  assert.equal(await ask("media",{isMainFrame:false}),false);
  assert.equal(await ask("media",{requestingUrl:"https://example.net"}),false);
  assert.equal(await ask("media",{mediaTypes:["audio","video"]}),false);
  assert.equal(await ask("geolocation"),false);
});
