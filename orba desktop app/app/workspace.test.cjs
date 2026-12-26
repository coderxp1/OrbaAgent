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
test("Desktop controls survive React root replacement and restore user preferences",()=>{
  class Element {
    constructor(tag){this.tag=tag;this.listeners={};this.children=[];this.dataset={};}
    setAttribute(name,value){this[name]=value;}
    append(...items){
      for(const item of items) if(typeof item==="object"){
        item.parentElement=this;this.children.push(item);
      }
    }
    querySelector(tag){return this.children.find(x=>x.tag===tag)||this.children.map(x=>x.querySelector(tag)).find(Boolean);}
    addEventListener(name,fn){this.listeners[name]=fn;}
    click(){this.listeners.click();}
  }
  const doc={
    body:new Element("body"),documentElement:new Element("html"),readyState:"complete",
    createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),
  };
  const saved=new Map();
  let restore;
  const ctx={
    document:doc,window:new Element("window"),process:{isMainFrame:true},location:{origin},
    setTimeout:fn=>fn(),localStorage:{getItem:key=>saved.get(key),setItem:(k,v)=>saved.set(k,v)},
    MutationObserver:class{constructor(fn){restore=fn;}observe(){}}
  };
  vm.runInNewContext(readFileSync(path.join(__dirname,"workspace-preload.js"),"utf8"),ctx);
  const control=id=>doc.body.children[0].children.find(el=>el.id===id);
  control("orba-desktop-sidebar").click();
  control("orba-desktop-theme").click();
  assert.equal(doc.documentElement.dataset.orbaRail,"closed");
  assert.equal(doc.documentElement.dataset.orbaMode,"light");
  doc.body=new Element("body");doc.documentElement=new Element("html");
  restore();restore();
  assert.equal(doc.body.children.length,1);
  assert.equal(doc.documentElement.dataset.orbaRail,"closed");
  assert.equal(doc.documentElement.dataset.orbaMode,"light");
  control("orba-desktop-sidebar").click();
  control("orba-desktop-theme").click();
  assert.equal(doc.documentElement.dataset.orbaRail,"open");
  assert.equal(doc.documentElement.dataset.orbaMode,"dark");
});
