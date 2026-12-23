// Electron glue for the computer-use bridge. Everything testable
// lives in bridge.js / bridge-policy.js / bridge-journal.js /
// bridge-channel.js / bridge-native.js; this file only adapts them
// to Electron: safeStorage for the device key, the global stop
// hotkey, the tray, the mini-indicator window, native dialogs, and
// IPC registration through backend.js's sender-validated handle().
//
// Policy mutations (enable, onboarding, rules, roots) are registered
// ONLY as local-UI handlers through that choke point. Tasks arriving
// over the channel have no path to them — there is no task-callable
// verb that changes policy (COMPUTER-USE-DESIGN.md §3, §4).
const path = require("node:path");
const fs = require("node:fs");
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  globalShortcut,
  ipcMain,
  nativeImage,
  safeStorage,
  dialog,
} = require("electron");

const { createPolicyStore } = require("./bridge-policy");
const { createJournal } = require("./bridge-journal");
const { createNativeLayer } = require("./bridge-native");
const { createChannel } = require("./bridge-channel");
const { createBridge } = require("./bridge");

// Device-key storage: ciphertext at rest in userData, plaintext only
// in main-process memory. safeStorage is DPAPI on Windows and
// Keychain on macOS; where the OS offers no encryption the key is
// stored base64 with 0600 permissions and the status surface says
// the device key is unencrypted — never silently.
function createSecretStore(userData) {
  const file = path.join(userData, "bridge-secrets.json");
  function readAll() {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  }
  function writeAll(map) {
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(map), { mode: 0o600 });
    fs.renameSync(temp, file);
  }
  return {
    encryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    read(name) {
      const entry = readAll()[name];
      if (!entry || typeof entry.data !== "string") return null;
      const raw = Buffer.from(entry.data, "base64");
      const plain = entry.enc ? safeStorage.decryptString(raw) : raw.toString("utf8");
      return Buffer.from(plain, "base64");
    },
    write(name, buffer) {
      const map = readAll();
      const enc = safeStorage.isEncryptionAvailable();
      const stored = enc
        ? safeStorage.encryptString(buffer.toString("base64"))
        : Buffer.from(buffer.toString("base64"), "utf8");
      map[name] = { enc, data: stored.toString("base64") };
      writeAll(map);
    },
    delete(name) {
      const map = readAll();
      delete map[name];
      writeAll(map);
    },
  };
}

function installBridge({ handle, request }) {
  const userData = app.getPath("userData");
  const secretStore = createSecretStore(userData);
  const policy = createPolicyStore({ dir: userData, secretStore });
  policy.ensureDeviceKey();
  const journal = createJournal({ dir: userData });
  const native = createNativeLayer();

  // --- Tray + mini-indicator -------------------------------------------
  let tray = null;
  let mini = null;
  function trayImage() {
    try {
      return nativeImage
        .createFromPath(path.join(__dirname, "orba-mascot.svg"))
        .resize({ width: 18, height: 18 });
    } catch {
      return nativeImage.createEmpty();
    }
  }
  function ensureMini() {
    if (mini && !mini.isDestroyed()) return mini;
    mini = new BrowserWindow({
      width: 210,
      height: 54,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      transparent: true,
      webPreferences: {
        preload: path.join(__dirname, "bridge-indicator-preload.js"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    mini.loadFile(path.join(__dirname, "bridge-indicator.html"));
    mini.on("closed", () => {
      mini = null;
    });
    return mini;
  }
  // The mini-indicator's Stop button cannot use backend.js's handle()
  // (that choke point admits only the main window's frame), so it gets
  // a dedicated channel that can do exactly one thing — stop — and
  // only from the mini window's own webContents.
  ipcMain.on("orba-bridge:mini-stop", (event) => {
    if (mini && !mini.isDestroyed() && event.sender === mini.webContents)
      bridge.stop("mini-indicator");
  });

  function onIndicatorChange(state) {
    if (tray && !tray.isDestroyed()) {
      tray.setToolTip(state === "idle" ? "Orba computer use: idle" : `Orba computer use: ${state}`);
      tray.setContextMenu(trayMenu(state));
    }
    if (state === "idle") {
      if (mini && !mini.isDestroyed()) mini.hide();
    } else {
      const win = ensureMini();
      const { screen } = require("electron");
      const area = screen.getPrimaryDisplay().workArea;
      win.setPosition(area.x + area.width - 226, area.y + area.height - 70);
      win.showInactive();
      win.webContents.send("orba-bridge:mini-state", state);
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win !== mini && win.webContents.getURL().endsWith("index.html")) {
        win.webContents.send("orba:bridgestate", state);
      }
    }
  }
  function trayMenu(state) {
    return Menu.buildFromTemplate([
      { label: `Computer use: ${state}`, enabled: false },
      { label: "Stop computer use", click: () => bridge.stop("tray") },
      { type: "separator" },
      {
        label: policy.bridgeEnabled ? "Disable the bridge" : "Enable the bridge",
        click: () => setEnabled(!policy.bridgeEnabled),
      },
    ]);
  }

  const bridge = createBridge({
    policy,
    journal,
    native,
    onIndicatorChange,
    pickProvider: async (kind) => {
      const properties =
        kind === "folder" ? ["openDirectory"] : kind === "file" ? ["openFile"] : [];
      if (!properties.length) return null; // 'save' picking is a later refinement; never fake it
      const result = await dialog.showOpenDialog({ properties });
      return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
    },
  });

  const channel = createChannel({
    transport: request,
    journal,
    deviceId: policy.deviceId,
    getInFlight: () => bridge.getInFlight(),
    onTask: (task) => bridge.runTask(task),
    onRemoteStop: () => bridge.stop("server"),
    onRevoke: (taskId) => {
      policy.endTaskGrants(taskId);
      bridge.stop("revoked");
    },
  });
  bridge.attachChannel(channel);

  function setEnabled(enabled) {
    policy.setBridgeEnabled(enabled);
    journal.append({
      kind: "policy",
      outcome: enabled ? "enabled" : "disabled",
      summary: `The bridge was ${enabled ? "enabled" : "disabled"} from local controls.`,
    });
    if (enabled) channel.start();
    else {
      channel.stop();
      bridge.stop("disabled");
    }
    if (tray && !tray.isDestroyed()) tray.setContextMenu(trayMenu(bridge.getIndicator()));
    return bridge.status();
  }

  // --- Local-UI IPC (through the sender-validated choke point) -----------
  handle("bridgeStatus", () => bridge.status());
  handle("bridgeStop", () => bridge.stop("ui"));
  handle("bridgeSetEnabled", (_, enabled) => setEnabled(enabled === true));
  handle("bridgeCompleteOnboarding", (_, input) => {
    const controlTier = input?.controlTier === true;
    const result = policy.completeOnboarding({ controlTier });
    journal.append({
      kind: "policy",
      outcome: "onboarded",
      summary: `Computer-use onboarding completed (control tier ${controlTier ? "on" : "off"}).`,
    });
    return result;
  });
  handle("bridgeAddRoot", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths.length) return null;
    const root = policy.addRoot(result.filePaths[0]);
    journal.append({
      kind: "policy",
      outcome: "root-added",
      summary: `Folder granted to the bridge: ${root.label}.`,
    });
    return root;
  });
  handle("bridgeRules", () => ({ rules: policy.listRules(), roots: policy.listRoots() }));
  handle("bridgeAddRule", (_, rule) => {
    if (!rule || typeof rule !== "object") throw new Error("Invalid permission rule.");
    const added = policy.addRule(rule);
    journal.append({
      kind: "policy",
      outcome: "rule-added",
      summary: `Local rule added: ${added.mode} for ${added.scopeClass}.`,
    });
    return added;
  });
  handle("bridgeRevokeRule", (_, ruleId) => {
    if (typeof ruleId !== "string" || !ruleId) throw new Error("Invalid rule.");
    const done = policy.revokeRule(ruleId);
    if (done)
      journal.append({
        kind: "policy",
        outcome: "rule-revoked",
        summary: `Local rule revoked: ${ruleId}.`,
      });
    return done;
  });
  handle("bridgeHistory", (_, limit) =>
    journal.recent(typeof limit === "number" ? Math.min(limit, 500) : 100).map((e) => ({
      seq: e.seq,
      ts: e.ts,
      kind: e.kind,
      verb: e.verb ?? null,
      outcome: e.outcome,
      summary: e.summary,
      location: "local",
    })),
  );

  // --- Global stop hotkey: registered now, before any window exists ------
  let hotkeyRegistered = false;
  try {
    hotkeyRegistered = globalShortcut.register(policy.stopHotkey, () => bridge.stop("hotkey"));
  } catch {
    hotkeyRegistered = false;
  }
  journal.append({
    kind: "policy",
    outcome: hotkeyRegistered ? "hotkey-registered" : "hotkey-unavailable",
    summary: `Global stop hotkey ${policy.stopHotkey}${hotkeyRegistered ? " registered." : " could not be registered (already in use?)."}`,
  });

  tray = new Tray(trayImage());
  tray.setToolTip("Orba computer use: idle");
  tray.setContextMenu(trayMenu("idle"));

  if (policy.bridgeEnabled) channel.start();

  app.once("will-quit", () => {
    try {
      globalShortcut.unregister(policy.stopHotkey);
    } catch {
      /* noop */
    }
  });

  return { bridge, policy, journal, channel, hotkeyRegistered };
}

module.exports = { installBridge };
