// Tests for the orba-native add-on adapter (bridge-native.js) and for
// the bridge's Job Object containment wiring (bridge.js). The add-on
// adapter is tested against a fake add-on that speaks the real
// protocol envelopes, plus — when the add-on has been built — against
// the real binary. The job wiring is tested against a fake native
// adapter whose terminateJob models the OS guarantee (it kills the
// assigned pid), because the guarantee itself is Windows-only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createPolicyStore } = require("./bridge-policy");
const { createJournal } = require("./bridge-journal");
const { createBridge } = require("./bridge");
const {
  createAddonNative,
  createNativeLayer,
  BridgeCapabilityError,
  CAPABILITIES,
} = require("./bridge-native");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake orba-native add-on: records calls, answers with protocol
// envelopes exactly as src/protocol.cc produces them.
function fakeAddon(handlers = {}) {
  const calls = [];
  const ok = (result) => JSON.stringify({ ok: true, result });
  const err = (code, message) => JSON.stringify({ ok: false, error: { code, message } });
  return {
    protocolVersion: 1,
    calls,
    async call(method, argsJson) {
      const args = JSON.parse(argsJson || "{}");
      calls.push({ method, args });
      if (handlers[method]) return handlers[method](args, { ok, err });
      if (method === "probe") {
        return ok({
          platform: "win32",
          available: Object.fromEntries(CAPABILITIES.map((c) => [c, c !== "capture"])),
          observeLimited: true,
        });
      }
      return err("capability-unavailable", `${method} is not available`);
    },
  };
}

function fakeFallback() {
  const calls = [];
  return {
    kind: "electron",
    platform: "win32",
    calls,
    async probe() {
      const available = Object.fromEntries(CAPABILITIES.map((c) => [c, false]));
      available.displayList = true;
      available.capture = true;
      available.windowList = true;
      return { available, observeLimited: true };
    },
    async listDisplays() {
      calls.push("listDisplays");
      return [{ id: "d1", bounds: { x: 0, y: 0, width: 10, height: 10 }, scaleFactor: 1 }];
    },
    async capture() {
      calls.push("capture");
      return { handle: "obs_fb", width: 10, height: 10, byteLength: 5 };
    },
    async listWindows() {
      calls.push("listWindows");
      return [{ handle: "window:1", appId: "unknown", title: "FB" }];
    },
    async abortCapture() {
      return true;
    },
  };
}

// ------------------------------------------------------------ adapter
test("addon adapter: methods route to protocol calls and results unwrap", async () => {
  const addon = fakeAddon({
    "window.list": (args, { ok }) =>
      ok({ windows: [{ handle: "win:2A", appId: "app#x", title: "T" }] }),
    "ax.snapshot": (args, { ok }) => ok({ nodes: [{ role: "button", text: "OK", x: 1, y: 2 }] }),
    "app.list": (args, { ok }) => ok({ apps: [{ id: "a", name: "A" }] }),
  });
  const native = createAddonNative(addon, null);
  assert.equal(native.kind, "addon");
  assert.deepEqual(await native.listWindows(), [{ handle: "win:2A", appId: "app#x", title: "T" }]);
  assert.deepEqual(await native.axSnapshot({ windowHandle: "win:2A", maxNodes: 5 }), [
    { role: "button", text: "OK", x: 1, y: 2 },
  ]);
  assert.deepEqual(await native.listApps("running"), [{ id: "a", name: "A" }]);
  assert.deepEqual(addon.calls.find((c) => c.method === "app.list").args, { kind: "running" });
});

test("addon adapter: capability-unavailable maps to the typed error; other codes survive", async () => {
  const addon = fakeAddon({
    "window.focusInfo": (args, { err }) =>
      err(
        "target-elevated",
        "That application is running as administrator; Orba cannot interact with it.",
      ),
  });
  const native = createAddonNative(addon, null);
  await assert.rejects(
    () => native.input({ kind: "click", windowHandle: "win:1", x: 0, y: 0 }),
    (e) => e instanceof BridgeCapabilityError && e.capability === "input",
  );
  await assert.rejects(
    () => native.focusInfo(),
    (e) => e.code === "target-elevated" && /running as administrator/.test(e.message),
  );
});

test("addon adapter: probe composes with the fallback for unclaimed capabilities", async () => {
  const native = createAddonNative(fakeAddon(), fakeFallback());
  const probe = await native.probe();
  assert.equal(probe.available.capture, true, "capture filled by the fallback");
  assert.equal(probe.available.axSnapshot, true, "ax from the add-on");
  assert.equal(probe.observeLimited, false, "every capability covered by the composition");
});

test("addon adapter: capture routing is honest about add-on window handles", async () => {
  const fallback = fakeFallback();
  const native = createAddonNative(fakeAddon(), fallback);
  const shot = await native.capture({ displayId: "d1" });
  assert.equal(shot.handle, "obs_fb", "display capture delegates to the fallback");
  await assert.rejects(
    () => native.capture({ windowHandle: "win:2A" }),
    (e) => e instanceof BridgeCapabilityError && e.capability === "capture",
  );
});

test("addon adapter: releaseInput sends the held labels as an array", async () => {
  const addon = fakeAddon({ "input.release": (args, { ok }) => ok({ released: args.held }) });
  const native = createAddonNative(addon, null);
  const out = await native.releaseInput(new Set(["key:Control+Enter"]));
  assert.deepEqual(out.released, ["key:Control+Enter"]);
  assert.deepEqual(addon.calls[0].args, { held: ["key:Control+Enter"] });
});

test("chooser: win32 with an add-on selects the addon adapter; other platforms do not", () => {
  const win = createNativeLayer({ platform: "win32", addon: fakeAddon() });
  assert.equal(win.kind, "addon");
  const linux = createNativeLayer({ platform: "linux", addon: fakeAddon() });
  assert.notEqual(linux.kind, "addon");
});

test("real add-on: adapter over the compiled binary (skips when unbuilt)", async (t) => {
  const addonPath = path.join(
    __dirname,
    "..",
    "native",
    "windows",
    "build",
    "Release",
    "orba_native.node",
  );
  if (!fs.existsSync(addonPath)) {
    t.skip("orba_native.node not built");
    return;
  }
  const native = createNativeLayer({ platform: "win32", addonPath });
  assert.equal(native.kind, "addon");
  const probe = await native.probe();
  if (process.platform !== "win32") {
    assert.ok(
      Object.values(probe.available).every((v) => v === false),
      "the stub platform reports every capability unavailable",
    );
    await assert.rejects(
      () => native.input({ kind: "click", windowHandle: "win:1", x: 0, y: 0 }),
      (e) => e instanceof BridgeCapabilityError,
    );
    await assert.rejects(
      () => native.createJob(),
      (e) => e instanceof BridgeCapabilityError,
    );
  }
});

// ------------------------------------------------------------ job wiring
function memorySecretStore() {
  const map = new Map();
  return {
    read: (n) => map.get(n) ?? null,
    write: (n, b) => map.set(n, Buffer.from(b)),
    delete: (n) => map.delete(n),
  };
}

function baseNative(extra = {}) {
  return {
    kind: "fake",
    platform: "test",
    async probe() {
      return {
        available: Object.fromEntries(CAPABILITIES.map((c) => [c, true])),
        observeLimited: false,
      };
    },
    async listDisplays() {
      return [];
    },
    async capture() {
      throw new BridgeCapabilityError("capture");
    },
    async listWindows() {
      return [];
    },
    async focusInfo() {
      return { windowHandle: null, appId: null, field: null };
    },
    async axSnapshot() {
      return [];
    },
    async listApps() {
      return [];
    },
    async launchApp() {},
    async focusWindow() {},
    async input() {},
    async releaseInput() {
      return { released: [] };
    },
    async abortCapture() {
      return false;
    },
    ...extra,
  };
}

function termEnv(t, native) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orba-bridge-jobs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = 1700000000000;
  const policy = createPolicyStore({ dir, secretStore: memorySecretStore(), now: () => clock });
  policy.ensureDeviceKey();
  policy.setBridgeEnabled(true);
  policy.completeOnboarding({ controlTier: true });
  const journal = createJournal({ dir, now: () => clock });
  const bridge = createBridge({ policy, journal, native, now: () => clock, killGraceMs: 50 });
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "orba-root-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const root = policy.addRoot(rootDir);
  policy.addRule({ scopeClass: `term:${root.id}`, scopeValue: "", mode: "allow_persistent" });
  return { bridge, root };
}

test("jobs: a term child is assigned to a per-exec job and the job is closed after", async (t) => {
  const events = [];
  const native = baseNative({
    async createJob() {
      events.push("create");
      return "job:1";
    },
    async assignProcessToJob(job, pid) {
      events.push(`assign:${job}:${pid > 0}`);
    },
    async terminateJob() {
      events.push("terminate");
    },
    async closeJob(job) {
      events.push(`close:${job}`);
    },
  });
  const { bridge, root } = termEnv(t, native);
  const result = await bridge.runTask({
    taskId: "tj1",
    steps: [
      {
        verb: "bridge.term.exec",
        args: { rootId: root.id, argv: [process.execPath, "-e", 'process.stdout.write("ok")'] },
      },
    ],
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(events, ["create", "assign:job:1:true", "close:job:1"]);
});

test("jobs: stop terminates the job (the OS tree-kill guarantee, modelled)", async (t) => {
  const events = [];
  let assignedPid = null;
  const native = baseNative({
    async createJob() {
      return "job:9";
    },
    async assignProcessToJob(job, pid) {
      assignedPid = pid;
    },
    async terminateJob() {
      events.push("terminate");
      if (assignedPid) process.kill(assignedPid, "SIGKILL");
    },
    async closeJob() {
      events.push("close");
    },
  });
  const { bridge, root } = termEnv(t, native);
  const running = bridge.runTask({
    taskId: "tj2",
    steps: [
      {
        verb: "bridge.term.exec",
        args: {
          rootId: root.id,
          argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
          timeoutMs: 30000,
        },
      },
    ],
  });
  await sleep(400);
  bridge.stop("hotkey");
  const result = await Promise.race([running, sleep(5000).then(() => ({ status: "hung" }))]);
  assert.equal(result.status, "stopped");
  assert.deepEqual(events, ["terminate", "close"]);
});

test("jobs: when job creation fails the exec still runs and stop uses the platform kill", async (t) => {
  let terminateCalls = 0;
  const native = baseNative({
    async createJob() {
      throw new Error("jobs unavailable");
    },
    async assignProcessToJob() {
      throw new Error("unreachable");
    },
    async terminateJob() {
      terminateCalls += 1;
    },
    async closeJob() {},
  });
  const { bridge, root } = termEnv(t, native);
  const running = bridge.runTask({
    taskId: "tj3",
    steps: [
      {
        verb: "bridge.term.exec",
        args: {
          rootId: root.id,
          argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
          timeoutMs: 30000,
        },
      },
    ],
  });
  await sleep(400);
  bridge.stop("hotkey");
  const result = await Promise.race([running, sleep(5000).then(() => ({ status: "hung" }))]);
  assert.equal(result.status, "stopped", "platform process-group kill still stops the task");
  assert.equal(terminateCalls, 0, "no job was recorded, so no job termination was attempted");
});
