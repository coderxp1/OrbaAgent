// Native layer for the computer-use bridge (COMPUTER-USE-DESIGN.md §9).
//
// One interface, per-OS implementations behind it:
//
//  - an ADDON adapter over the orba-native N-API add-on
//    (native/windows), the real Windows layer: UI Automation
//    snapshots and focus info, SendInput, window/app enumeration,
//    app launch, and Job Object containment for terminal children.
//    It composes with the Electron adapter for the capabilities the
//    add-on deliberately does not claim (capture v1 is
//    desktopCapturer's, per the design);
//  - a NULL adapter that reports every native capability as
//    unavailable and refuses every native call with a typed error —
//    it never fakes a result; and
//  - an ELECTRON adapter over desktopCapturer, the documented
//    built-in subset (display list, screen/window capture, window
//    labels). It is honestly observe-limited: accessibility, input,
//    app launch and focus have no truthful built-in source, so the
//    probe reports them unavailable and the verbs refuse.
//
// Pixels never leave this layer: capture returns a handle plus
// derived metadata, and the image bytes stay in the adapter's map.
//
// There is deliberately no elevation surface anywhere in this file
// (no runas, no sudo, no privileged helper — elevation is refused
// by design). If a target runs elevated,
// the OS (UIPI) blocks interaction and the bridge reports that —
// see COMPUTER-USE-DESIGN.md §8.
const path = require("node:path");
const { randomUUID } = require("node:crypto");

class BridgeCapabilityError extends Error {
  constructor(capability) {
    super("That capability is not available on this device.");
    this.code = "BRIDGE_CAPABILITY_UNAVAILABLE";
    this.capability = capability;
  }
}

const CAPABILITIES = [
  "displayList",
  "capture",
  "windowList",
  "focusInfo",
  "axSnapshot",
  "appList",
  "appLaunch",
  "windowFocus",
  "input",
];

function emptyAvailability() {
  return Object.fromEntries(CAPABILITIES.map((name) => [name, false]));
}

function createNullNative(platform = process.platform) {
  const unavailable = (capability) => async () => {
    throw new BridgeCapabilityError(capability);
  };
  return {
    kind: "null",
    platform,
    async probe() {
      return { available: emptyAvailability(), observeLimited: true };
    },
    listDisplays: unavailable("displayList"),
    capture: unavailable("capture"),
    listWindows: unavailable("windowList"),
    focusInfo: unavailable("focusInfo"),
    axSnapshot: unavailable("axSnapshot"),
    listApps: unavailable("appList"),
    launchApp: unavailable("appLaunch"),
    focusWindow: unavailable("windowFocus"),
    input: unavailable("input"),
    async releaseInput() {
      return { released: [] };
    }, // nothing can be held: input never succeeds here
    async abortCapture() {
      return false;
    },
  };
}

function createElectronNative(electron) {
  const { desktopCapturer, screen } = electron ?? {};
  if (!desktopCapturer || !screen)
    throw new Error("Electron native adapter requires desktopCapturer and screen.");
  const captures = new Map(); // handle -> { image, width, height, byteLength }
  const unavailable = (capability) => async () => {
    throw new BridgeCapabilityError(capability);
  };

  async function probe() {
    const available = emptyAvailability();
    available.displayList = true;
    available.capture = true;
    available.windowList = true;
    return { available, observeLimited: true };
  }

  async function listDisplays() {
    return screen.getAllDisplays().map((d) => ({
      id: String(d.id),
      bounds: d.bounds,
      scaleFactor: d.scaleFactor,
    }));
  }

  async function capture({ displayId, windowHandle, maxDimension = 1280 }) {
    const size = Math.max(64, Math.min(4096, Math.floor(maxDimension) || 1280));
    const sources = await desktopCapturer.getSources({
      types: windowHandle ? ["window"] : ["screen"],
      thumbnailSize: { width: size, height: size },
    });
    const source = windowHandle
      ? sources.find((s) => s.id === windowHandle)
      : displayId
        ? (sources.find((s) => String(s.display_id) === String(displayId)) ?? sources[0])
        : sources[0];
    if (!source) throw new Error("Nothing to capture for that target.");
    const image = source.thumbnail;
    const dims = image.getSize();
    const png = image.toPNG();
    const handle = `obs_${randomUUID()}`;
    captures.set(handle, { image, width: dims.width, height: dims.height, byteLength: png.length });
    if (captures.size > 32) captures.delete(captures.keys().next().value); // bounded retention
    return { handle, width: dims.width, height: dims.height, byteLength: png.length };
  }

  async function listWindows() {
    const sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: { width: 0, height: 0 },
    });
    // Window sources carry a title label only; there is no honest
    // app attribution without the native module, so appId is
    // reported as unknown rather than guessed.
    return sources.map((s) => ({
      handle: s.id,
      appId: "unknown",
      title: String(s.name || "").slice(0, 200),
    }));
  }

  return {
    kind: "electron",
    platform: process.platform,
    probe,
    listDisplays,
    capture,
    listWindows,
    focusInfo: unavailable("focusInfo"),
    axSnapshot: unavailable("axSnapshot"),
    listApps: unavailable("appList"),
    launchApp: unavailable("appLaunch"),
    focusWindow: unavailable("windowFocus"),
    input: unavailable("input"),
    async releaseInput() {
      return { released: [] };
    },
    async abortCapture() {
      return false;
    },
    _captures: captures, // pixels stay in main; exposed only for tests/diagnostics inside main
  };
}

// --- Add-on adapter (orba-native, native/windows) ----------------------
// The add-on speaks the JSON protocol in native/windows/src/protocol.h:
// call(method, argsJson) resolves with an envelope string. This adapter
// translates between the envelope and the adapter interface, mapping
// the protocol's capability-unavailable code back onto the same typed
// error the other adapters throw, and preserving the other error codes
// (target-elevated, not-found, os-error, invalid-arguments) on the
// thrown error so the journal records what actually happened.
const METHOD_CAPABILITY = {
  "display.list": "displayList",
  "window.list": "windowList",
  "window.focusInfo": "focusInfo",
  "ax.snapshot": "axSnapshot",
  "app.list": "appList",
  "app.launch": "appLaunch",
  "window.focus": "windowFocus",
  input: "input",
  "input.release": "input",
};

function createAddonNative(addon, fallback = null) {
  if (!addon || typeof addon.call !== "function" || addon.protocolVersion !== 1) {
    throw new Error("orba-native add-on does not speak protocol version 1.");
  }
  let probeCache = null;

  async function call(method, args) {
    const raw = await addon.call(method, JSON.stringify(args ?? {}));
    const envelope = JSON.parse(raw);
    if (envelope?.ok) return envelope.result;
    const code = envelope?.error?.code ?? "internal";
    const message = envelope?.error?.message ?? "The native layer failed.";
    if (code === "capability-unavailable") {
      throw new BridgeCapabilityError(METHOD_CAPABILITY[method] ?? "input");
    }
    throw Object.assign(new Error(message), { code });
  }

  async function probe() {
    if (!probeCache) {
      const own = await call("probe", {});
      const available = { ...emptyAvailability(), ...(own.available ?? {}) };
      let observeLimited = own.observeLimited !== false;
      if (fallback) {
        // Composition: capabilities the add-on does not claim are
        // filled by the Electron adapter where it honestly has them
        // (capture and display list in v1).
        const fb = await fallback.probe();
        for (const name of CAPABILITIES) {
          if (!available[name] && fb.available[name]) available[name] = true;
        }
        observeLimited = CAPABILITIES.some((name) => !available[name]);
      }
      probeCache = { available, observeLimited };
    }
    return probeCache;
  }

  async function routed(capability, addonFn, fallbackFn) {
    const { available } = await probe();
    if (available[capability] && addonOwns(capability)) return addonFn();
    if (fallback && fallbackFn) return fallbackFn();
    if (addonFn) return addonFn(); // surfaces the typed unavailable error
    throw new BridgeCapabilityError(capability);
  }

  // Capabilities the add-on itself provides when present. Capture is
  // never the add-on's in v1 (see protocol.h); display list and
  // window list prefer the add-on's real data over the fallback's.
  function addonOwns(capability) {
    return capability !== "capture";
  }

  return {
    kind: "addon",
    platform: "win32",
    probe,
    async listDisplays() {
      return routed(
        "displayList",
        async () => (await call("display.list", {})).displays,
        fallback ? () => fallback.listDisplays() : null,
      );
    },
    async capture(args) {
      // A window handle minted by the add-on ("win:…") names a real
      // HWND the Electron capture cannot resolve, and per-window
      // capture is not an add-on capability in v1: refuse honestly
      // instead of capturing the wrong thing.
      if (typeof args?.windowHandle === "string" && args.windowHandle.startsWith("win:")) {
        throw new BridgeCapabilityError("capture");
      }
      if (fallback) return fallback.capture(args);
      throw new BridgeCapabilityError("capture");
    },
    async listWindows() {
      return routed(
        "windowList",
        async () => (await call("window.list", {})).windows,
        fallback ? () => fallback.listWindows() : null,
      );
    },
    async focusInfo() {
      return call("window.focusInfo", {});
    },
    async axSnapshot(args) {
      return (await call("ax.snapshot", args)).nodes;
    },
    async listApps(kind) {
      return (await call("app.list", { kind })).apps;
    },
    async launchApp(appId) {
      await call("app.launch", { appId });
    },
    async focusWindow(windowHandle) {
      await call("window.focus", { windowHandle });
    },
    async input(args) {
      await call("input", args);
    },
    async releaseInput(held) {
      const labels = held ? Array.from(held) : [];
      const result = await call("input.release", { held: labels });
      return { released: result.released ?? [] };
    },
    async abortCapture() {
      return fallback ? fallback.abortCapture() : false;
    },
    // Job Object containment for bridge.term.exec (design §6). The
    // bridge uses these only when present; the add-on's stub
    // platform answers capability-unavailable and the bridge falls
    // back to its platform kill, so presence here is not a promise.
    async createJob() {
      return (await call("job.create", {})).job;
    },
    async assignProcessToJob(job, pid) {
      await call("job.assign", { job, pid });
    },
    async terminateJob(job) {
      await call("job.terminate", { job });
    },
    async closeJob(job) {
      await call("job.close", { job });
    },
  };
}

function loadAddon(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.ORBA_NATIVE_ADDON_PATH,
    // Packaged location (electron-builder files entry in package.json).
    path.join(__dirname, "native", "orba_native.node"),
    // Development location (node-gyp output in the repo tree).
    path.join(__dirname, "..", "native", "windows", "build", "Release", "orba_native.node"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const addon = require(candidate);
      if (addon && typeof addon.call === "function" && addon.protocolVersion === 1) return addon;
    } catch {
      /* not built or not loadable: keep looking */
    }
  }
  return null;
}

// Chooser used by the Electron glue: the real add-on first on
// Windows, then the built-in subset, then the null adapter. Absent
// the add-on, the bridge degrades and says so via the probe.
function createNativeLayer(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const addon = options.addon ?? loadAddon(options.addonPath);
    if (addon) {
      let fallback = null;
      try {
        const electron = require("electron");
        if (electron?.desktopCapturer && electron.screen) fallback = createElectronNative(electron);
      } catch {
        /* tests/tooling: add-on only */
      }
      return createAddonNative(addon, fallback);
    }
  }
  try {
    const electron = require("electron");
    if (electron?.desktopCapturer && electron.screen) return createElectronNative(electron);
  } catch {
    /* not running under Electron (tests, tooling) */
  }
  return createNullNative();
}

module.exports = {
  createNullNative,
  createElectronNative,
  createAddonNative,
  createNativeLayer,
  BridgeCapabilityError,
  CAPABILITIES,
};
