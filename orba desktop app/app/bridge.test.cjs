// Node-based tests for the computer-use bridge. These run in plain
// Node (no Electron, no backend): policy enforcement, grant scoping
// and expiry, the verb dispatcher, the global stop (including with
// the backend unreachable), the append-only journal, and the task
// channel's offline behaviour. The Electron glue in
// bridge-electron.js is intentionally thin and not covered here.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createPolicyStore } = require("./bridge-policy");
const { createJournal } = require("./bridge-journal");
const { createChannel } = require("./bridge-channel");
const { createBridge } = require("./bridge");
const { createNullNative, BridgeCapabilityError, CAPABILITIES } = require("./bridge-native");

function memorySecretStore() {
  const map = new Map();
  return {
    map,
    read: (name) => map.get(name) ?? null,
    write: (name, buffer) => map.set(name, Buffer.from(buffer)),
    delete: (name) => map.delete(name),
  };
}

function fakeNative() {
  const calls = [];
  const state = {
    field: { role: "textbox", isCredential: false },
    focusInfoError: false,
    captureGate: null,
    inputGate: null,
    released: null,
    launched: [],
  };
  return {
    kind: "fake",
    platform: "test",
    calls,
    state,
    async probe() {
      return {
        available: Object.fromEntries(CAPABILITIES.map((c) => [c, true])),
        observeLimited: false,
      };
    },
    async listDisplays() {
      calls.push("listDisplays");
      return [{ id: "1", bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }];
    },
    async capture() {
      calls.push("capture");
      if (state.captureGate) await state.captureGate;
      return { handle: "obs_1", width: 800, height: 600, byteLength: 1234 };
    },
    async listWindows() {
      calls.push("listWindows");
      return [{ handle: "win1", appId: "fixture.app", title: "Fixture Window" }];
    },
    async focusInfo() {
      calls.push("focusInfo");
      if (state.focusInfoError) throw new Error("accessibility unavailable");
      return { windowHandle: "win1", appId: "fixture.app", field: state.field };
    },
    async axSnapshot() {
      calls.push("axSnapshot");
      return [{ role: "button", text: "OK" }];
    },
    async listApps() {
      calls.push("listApps");
      return [{ id: "fixture.app", name: "Fixture" }];
    },
    async launchApp(appId) {
      calls.push("launchApp");
      state.launched.push(appId);
    },
    async focusWindow() {
      calls.push("focusWindow");
    },
    async input(action) {
      calls.push(`input:${action.kind}`);
      if (state.inputGate) await state.inputGate;
    },
    async releaseInput(held) {
      calls.push("releaseInput");
      state.released = held;
      return { released: held };
    },
    async abortCapture() {
      calls.push("abortCapture");
      return true;
    },
  };
}

function makeEnv(t, native) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orba-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 1700000000000;
  const secrets = memorySecretStore();
  const policy = createPolicyStore({ dir, secretStore: secrets, now: () => clock });
  policy.ensureDeviceKey();
  const journal = createJournal({ dir, now: () => clock });
  const bridge = createBridge({
    policy,
    journal,
    native: native ?? fakeNative(),
    now: () => clock,
    killGraceMs: 50,
  });
  return {
    dir,
    policy,
    journal,
    bridge,
    secrets,
    advance: (ms) => {
      clock += ms;
    },
  };
}

function enable(env, control = true) {
  env.policy.setBridgeEnabled(true);
  env.policy.completeOnboarding({ controlTier: control });
}
function grant(env, scopeClass, extra = {}) {
  return env.policy.addRule({ scopeClass, scopeValue: "", mode: "allow_persistent", ...extra });
}
function verbEntries(env, verb) {
  return env.journal.readAll().filter((e) => e.kind === "verb" && (!verb || e.verb === verb));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- policy
test("policy: disabled bridge and missing onboarding refuse before any grant check", (t) => {
  const env = makeEnv(t);
  grant(env, "observe");
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).reason, "bridge-disabled");
  env.policy.setBridgeEnabled(true);
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).reason, "onboarding-required");
  env.policy.completeOnboarding({ controlTier: false });
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).allowed, true);
});

test("policy: deny wins over allow, and revoked deny no longer blocks", (t) => {
  const env = makeEnv(t);
  enable(env);
  grant(env, "observe");
  const deny = env.policy.addRule({ scopeClass: "observe", scopeValue: "", mode: "deny" });
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).reason, "denied");
  env.policy.revokeRule(deny.id);
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).allowed, true);
});

test("policy: allow_once is consumed exactly once, at use time", (t) => {
  const env = makeEnv(t);
  enable(env);
  env.policy.addRule({ scopeClass: "observe", scopeValue: "", mode: "allow_once" });
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).allowed, true);
  assert.equal(env.policy.authorize({ scopeClass: "observe" }).reason, "no-grant");
});

test("policy: task grants are bound to their task, expire, and die with the task", (t) => {
  const env = makeEnv(t);
  enable(env);
  env.policy.addRule({
    scopeClass: "observe",
    scopeValue: "",
    mode: "allow_task",
    taskId: "task-a",
    ttlMs: 60000,
  });
  assert.equal(
    env.policy.authorize({ scopeClass: "observe", taskId: "task-b" }).reason,
    "no-grant",
  );
  assert.equal(env.policy.authorize({ scopeClass: "observe", taskId: "task-a" }).allowed, true);
  env.advance(61000);
  assert.equal(
    env.policy.authorize({ scopeClass: "observe", taskId: "task-a" }).reason,
    "no-grant",
  );
  env.policy.addRule({
    scopeClass: "observe",
    scopeValue: "",
    mode: "allow_task",
    taskId: "task-c",
  });
  env.policy.endTaskGrants("task-c");
  assert.equal(
    env.policy.authorize({ scopeClass: "observe", taskId: "task-c" }).reason,
    "no-grant",
  );
});

test("policy: persistent rules always carry an expiry; expired rules are inert", (t) => {
  const env = makeEnv(t);
  enable(env);
  const rule = grant(env, "observe");
  assert.ok(
    typeof rule.expiresAt === "number" && rule.expiresAt > rule.createdAt,
    "persistent rules expire",
  );
  env.policy.addRule({
    scopeClass: "observe:screen",
    scopeValue: "",
    mode: "allow_persistent",
    ttlMs: 1000,
  });
  env.advance(2000);
  assert.equal(env.policy.authorize({ scopeClass: "observe:screen" }).reason, "no-grant");
});

test("policy: control tier gates control verbs even when a grant exists", (t) => {
  const env = makeEnv(t);
  enable(env, false); // control tier off
  grant(env, "control:fixture.app");
  assert.equal(
    env.policy.authorize({ scopeClass: "control:fixture.app", needsControl: true }).reason,
    "control-tier-off",
  );
  env.policy.setControlTierEnabled(true);
  assert.equal(
    env.policy.authorize({ scopeClass: "control:fixture.app", needsControl: true }).allowed,
    true,
  );
});

test("policy: the device key lives in the secret store, never in the policy JSON", (t) => {
  const env = makeEnv(t);
  const { deviceId, fingerprint } = env.policy.ensureDeviceKey();
  assert.ok(deviceId);
  const raw = fs.readFileSync(path.join(env.dir, "bridge-policy.json"), "utf8");
  assert.ok(raw.includes(fingerprint));
  const key = env.secrets.map.get("orba-bridge-device-key");
  assert.ok(Buffer.isBuffer(key) && key.length === 32);
  assert.ok(!raw.includes(key.toString("base64")), "key material must not appear in the JSON");
  assert.equal(env.policy.ensureDeviceKey().fingerprint, fingerprint, "key is stable across calls");
});

// ---------------------------------------------------------------- journal
test("journal: append-only bytes, sequence survives recreation, sync shape carries location", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orba-journal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bridge-journal.jsonl");
  const j1 = createJournal({ dir });
  j1.append({ kind: "task", outcome: "begun", summary: "one" });
  const afterFirst = fs.readFileSync(file, "utf8");
  j1.append({ kind: "task", outcome: "completed", summary: "two" });
  const afterSecond = fs.readFileSync(file, "utf8");
  assert.ok(afterSecond.startsWith(afterFirst), "later appends never rewrite earlier bytes");
  const j2 = createJournal({ dir });
  const third = j2.append({ kind: "task", outcome: "begun", summary: "three" });
  assert.equal(third.seq, 3, "sequence continues across restarts");
  const pending = j2.pendingSync("device-1");
  assert.equal(pending.length, 3);
  assert.ok(pending.every((e) => e.location === "local" && e.deviceId === "device-1"));
  j2.markSynced(2);
  assert.deepEqual(
    j2.pendingSync("device-1").map((e) => e.seq),
    [3],
  );
  assert.equal(typeof j2.append, "function");
  assert.equal(j2.delete, undefined, "the journal exposes no deletion API");
  assert.equal(j2.update, undefined, "the journal exposes no mutation API");
});

// ---------------------------------------------------------------- dispatcher
test("dispatcher: unknown verbs are refused and journaled, never executed", async (t) => {
  const env = makeEnv(t);
  enable(env);
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.shell", args: {} }],
  });
  assert.equal(result.status, "refused");
  const entry = verbEntries(env, "bridge.shell")[0];
  assert.equal(entry.outcome, "refused");
  assert.equal(entry.summary.includes("Unknown bridge verb"), true);
});

test("dispatcher: a granted observe verb runs; an ungranted one refuses before the native layer", async (t) => {
  const native = fakeNative();
  const env2 = makeEnv(t, native);
  enable(env2);
  let result = await env2.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.display.list", args: {} }],
  });
  assert.equal(result.status, "refused");
  assert.equal(native.calls.includes("listDisplays"), false);
  grant(env2, "observe");
  result = await env2.bridge.runTask({
    taskId: "t2",
    steps: [{ verb: "bridge.display.list", args: {} }],
  });
  assert.equal(result.status, "completed");
  assert.ok(native.calls.includes("listDisplays"));
  const entry = verbEntries(env2, "bridge.display.list").at(-1);
  assert.equal(entry.authRef.mode, "allow_persistent");
});

test("dispatcher: unexpected arguments are refused", async (t) => {
  const env = makeEnv(t);
  enable(env);
  grant(env, "observe");
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.display.list", args: { evil: "x" } }],
  });
  assert.equal(result.status, "refused");
  assert.equal(verbEntries(env).at(-1).summary.includes("Unexpected argument"), true);
});

test("dispatcher: task grants apply only inside their task and are revoked when it ends", async (t) => {
  const env = makeEnv(t);
  enable(env);
  env.policy.addRule({
    scopeClass: "observe",
    scopeValue: "",
    mode: "allow_task",
    taskId: "task-a",
  });
  let result = await env.bridge.runTask({
    taskId: "task-b",
    steps: [{ verb: "bridge.display.list", args: {} }],
  });
  assert.equal(result.status, "refused");
  result = await env.bridge.runTask({
    taskId: "task-a",
    steps: [{ verb: "bridge.display.list", args: {} }],
  });
  assert.equal(result.status, "completed");
  result = await env.bridge.runTask({
    taskId: "task-a",
    steps: [{ verb: "bridge.display.list", args: {} }],
  });
  assert.equal(result.status, "refused", "the grant died with the first task run");
});

test("dispatcher: accessibility text is labelled untrusted in the step result", async (t) => {
  const env = makeEnv(t);
  enable(env);
  grant(env, "observe:accessibility");
  grant(env, "observe");
  const seen = [];
  const channel = {
    isOnline: () => true,
    getState: () => "online",
    ack: async () => true,
    notifyStop: async () => true,
    deliverResult: async (payload) => {
      seen.push(payload);
      return true;
    },
  };
  env.bridge.attachChannel(channel);
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [
      { verb: "bridge.window.list", args: {} },
      { verb: "bridge.ax.snapshot", args: { windowHandle: "win1" } },
    ],
  });
  assert.equal(result.status, "completed");
  const ax = seen.find((p) => p.stepIndex === 1);
  assert.equal(ax.data.nodes[0].text.trust, "untrusted-observation");
});

// ---------------------------------------------------------------- input safety
function inputEnv(t, native) {
  const env = makeEnv(t, native);
  enable(env);
  grant(env, "observe");
  grant(env, "control:fixture.app");
  return env;
}
const inputTask = (taskId, step) => ({
  taskId,
  steps: [{ verb: "bridge.window.list", args: {} }, step],
});

test("input: typing into a credential field is refused and nothing is typed", async (t) => {
  const native = fakeNative();
  native.state.field = { role: "password", isCredential: true };
  const env = inputEnv(t, native);
  const result = await env.bridge.runTask(
    inputTask("t1", { verb: "bridge.input.type", args: { windowHandle: "win1", text: "hunter2" } }),
  );
  assert.equal(result.status, "refused");
  assert.equal(native.calls.includes("input:type"), false);
  assert.equal(verbEntries(env, "bridge.input.type")[0].summary.includes("credential-field"), true);
});

test("input: typing is refused when the focused field cannot be verified", async (t) => {
  const native = fakeNative();
  native.state.focusInfoError = true;
  const env = inputEnv(t, native);
  const result = await env.bridge.runTask(
    inputTask("t1", { verb: "bridge.input.type", args: { windowHandle: "win1", text: "hello" } }),
  );
  assert.equal(result.status, "refused");
  assert.equal(native.calls.includes("input:type"), false);
});

test("input: typing into an ordinary field succeeds; journal never stores the text", async (t) => {
  const native = fakeNative();
  const env = inputEnv(t, native);
  const result = await env.bridge.runTask(
    inputTask("t1", {
      verb: "bridge.input.type",
      args: { windowHandle: "win1", text: "a secret note" },
    }),
  );
  assert.equal(result.status, "completed");
  assert.ok(native.calls.includes("input:type"));
  const raw = fs.readFileSync(path.join(env.dir, "bridge-journal.jsonl"), "utf8");
  assert.equal(raw.includes("a secret note"), false, "typed text is never journaled");
});

test("input: verbs against a window the task never listed are refused", async (t) => {
  const native = fakeNative();
  const env = inputEnv(t, native);
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.input.click", args: { windowHandle: "nope", x: 1, y: 2 } }],
  });
  assert.equal(result.status, "refused");
  assert.equal(
    native.calls.some((c) => c.startsWith("input:")),
    false,
  );
});

test("input: malformed chords are refused before the native layer", async (t) => {
  const native = fakeNative();
  const env = inputEnv(t, native);
  const result = await env.bridge.runTask(
    inputTask("t1", {
      verb: "bridge.input.key",
      args: { windowHandle: "win1", chord: "Control+Banana+💣" },
    }),
  );
  assert.equal(result.status, "refused");
  assert.equal(native.calls.includes("input:key"), false);
});

// ---------------------------------------------------------------- filesystem
function fsEnv(t) {
  const env = makeEnv(t);
  enable(env);
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "orba-root-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const root = env.policy.addRoot(rootDir);
  return { env, root, rootDir };
}

test("fs: read/list honour the root scope; escapes and symlink escapes are refused", async (t) => {
  const { env, root, rootDir } = fsEnv(t);
  fs.writeFileSync(path.join(rootDir, "note.txt"), "hello");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "orba-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
  fs.symlinkSync(outside, path.join(rootDir, "escape-link"));

  let result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.fs.read", args: { rootId: root.id, path: "note.txt" } }],
  });
  assert.equal(result.status, "refused", "no grant yet");
  grant(env, `fs:${root.id}:read`);
  result = await env.bridge.runTask({
    taskId: "t2",
    steps: [{ verb: "bridge.fs.read", args: { rootId: root.id, path: "note.txt" } }],
  });
  assert.equal(result.status, "completed");
  result = await env.bridge.runTask({
    taskId: "t3",
    steps: [{ verb: "bridge.fs.read", args: { rootId: root.id, path: "../outside.txt" } }],
  });
  assert.equal(result.status, "refused");
  result = await env.bridge.runTask({
    taskId: "t4",
    steps: [{ verb: "bridge.fs.read", args: { rootId: root.id, path: "escape-link/secret.txt" } }],
  });
  assert.equal(result.status, "refused", "symlink escape refused");
  assert.equal(verbEntries(env, "bridge.fs.read").at(-1).summary.includes("symlink-escape"), true);
});

test("fs: write creates a new file atomically; overwriting needs a task grant naming the file", async (t) => {
  const { env, root, rootDir } = fsEnv(t);
  grant(env, `fs:${root.id}:write`);
  const step = {
    verb: "bridge.fs.write",
    args: { rootId: root.id, path: "out.txt", content: "v1" },
    idempotencyKey: "w1",
  };
  let result = await env.bridge.runTask({ taskId: "t1", steps: [step] });
  assert.equal(result.status, "completed");
  assert.equal(fs.readFileSync(path.join(rootDir, "out.txt"), "utf8"), "v1");
  assert.equal(fs.statSync(path.join(rootDir, "out.txt")).mode & 0o777, 0o600);
  assert.equal(
    fs.existsSync(path.join(rootDir, "out.txt.orba-partial")),
    false,
    "no partial file remains",
  );

  const overwrite = {
    verb: "bridge.fs.write",
    args: { rootId: root.id, path: "out.txt", content: "v2" },
    idempotencyKey: "w2",
  };
  result = await env.bridge.runTask({ taskId: "t2", steps: [overwrite] });
  assert.equal(result.status, "refused", "persistent root grant is not enough to overwrite");
  env.policy.addRule({
    scopeClass: `fs:${root.id}:write`,
    scopeValue: "out.txt",
    mode: "allow_task",
    taskId: "t3",
  });
  result = await env.bridge.runTask({ taskId: "t3", steps: [overwrite] });
  assert.equal(result.status, "completed");
  assert.equal(fs.readFileSync(path.join(rootDir, "out.txt"), "utf8"), "v2");
});

// ---------------------------------------------------------------- terminal
test("term: elevation tools are refused; a real argv runs without a shell", async (t) => {
  const { env, root } = fsEnv(t);
  grant(env, `term:${root.id}`);
  let result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.term.exec", args: { rootId: root.id, argv: ["sudo", "ls"] } }],
  });
  assert.equal(result.status, "refused");
  assert.equal(verbEntries(env, "bridge.term.exec")[0].summary.includes("elevation-tool"), true);

  const seen = [];
  env.bridge.attachChannel({
    isOnline: () => true,
    getState: () => "online",
    ack: async () => true,
    notifyStop: async () => true,
    deliverResult: async (p) => {
      seen.push(p);
      return true;
    },
  });
  result = await env.bridge.runTask({
    taskId: "t2",
    steps: [
      {
        verb: "bridge.term.exec",
        args: {
          rootId: root.id,
          argv: [process.execPath, "-e", 'process.stdout.write("hello-bridge")'],
        },
      },
    ],
  });
  assert.equal(result.status, "completed");
  assert.equal(seen[0].data.exitCode, 0);
  assert.ok(seen[0].data.tail.includes("hello-bridge"));
});

// ---------------------------------------------------------------- idempotency
test("idempotency: a duplicated externally-visible step is reported, not re-executed", async (t) => {
  const native = fakeNative();
  const env = makeEnv(t, native);
  enable(env);
  grant(env, "app:fixture.app");
  const task = {
    taskId: "t1",
    steps: [
      { verb: "bridge.app.launch", args: { appId: "fixture.app" }, idempotencyKey: "launch-1" },
    ],
  };
  let result = await env.bridge.runTask(task);
  assert.equal(result.status, "completed");
  result = await env.bridge.runTask({ ...task, taskId: "t2" });
  assert.equal(result.status, "completed");
  assert.equal(native.state.launched.length, 1, "the app was launched exactly once");
  assert.equal(verbEntries(env, "bridge.app.launch").length, 1);
  assert.equal(env.journal.readAll().filter((e) => e.kind === "verb-duplicate").length, 1);
});

test("idempotency: externally-visible verbs without a key are refused", async (t) => {
  const native = fakeNative();
  const env = makeEnv(t, native);
  enable(env);
  grant(env, "app:fixture.app");
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.app.launch", args: { appId: "fixture.app" } }],
  });
  assert.equal(result.status, "refused");
  assert.equal(native.state.launched.length, 0);
});

// ---------------------------------------------------------------- global stop
test("stop: halts a running terminal task, kills its process tree, revokes its grants", async (t) => {
  const { env, root } = fsEnv(t);
  grant(env, `term:${root.id}`);
  env.policy.addRule({
    scopeClass: "observe",
    scopeValue: "",
    mode: "allow_task",
    taskId: "long-task",
  });
  const running = env.bridge.runTask({
    taskId: "long-task",
    steps: [
      {
        verb: "bridge.term.exec",
        args: {
          rootId: root.id,
          argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
          timeoutMs: 30000,
        },
      },
      { verb: "bridge.display.list", args: {} },
    ],
  });
  await sleep(300);
  const outcome = env.bridge.stop("hotkey");
  assert.equal(outcome.stoppedTaskId, "long-task");
  const result = await Promise.race([running, sleep(5000).then(() => ({ status: "hung" }))]);
  assert.equal(result.status, "stopped");
  assert.equal(
    env.policy.authorize({ scopeClass: "observe", taskId: "long-task" }).reason,
    "no-grant",
    "task grants revoked by stop",
  );
  assert.ok(env.journal.readAll().some((e) => e.kind === "stop"));
});

test("stop: releases input the bridge is holding", async (t) => {
  const native = fakeNative();
  const env = inputEnv(t, native);
  const result = await env.bridge.runTask(
    inputTask("t1", {
      verb: "bridge.input.key",
      args: { windowHandle: "win1", chord: "Control", action: "press" },
    }),
  );
  assert.equal(result.status, "completed");
  assert.deepEqual([...env.bridge._heldInput], ["key:Control"]);
  env.bridge.stop("tray");
  await sleep(10);
  assert.deepEqual(native.state.released, ["key:Control"]);
  assert.equal(env.bridge._heldInput.size, 0);
});

test("stop: triple stop within two seconds is a panic that disables the bridge", async (t) => {
  const env = makeEnv(t);
  enable(env);
  env.bridge.stop("ui");
  env.bridge.stop("ui");
  const third = env.bridge.stop("ui");
  assert.equal(third.panic, true);
  assert.equal(third.bridgeEnabled, false);
  assert.equal(env.policy.bridgeEnabled, false);
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.display.list", args: {} }],
  });
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "bridge-disabled");
  assert.ok(env.journal.readAll().some((e) => e.outcome === "panic-disable"));
});

test("stop: works with the backend completely unreachable", async (t) => {
  const env = makeEnv(t);
  enable(env);
  grant(env, "observe");
  const deadTransport = async () => {
    throw new Error("ECONNREFUSED");
  };
  const channel = createChannel({
    transport: deadTransport,
    journal: env.journal,
    deviceId: "dev",
    onTask: async () => {},
    schedule: () => 0,
    unschedule: () => {},
  });
  env.bridge.attachChannel(channel);
  await assert.rejects(channel.connectOnce(), /unreachable/);
  assert.equal(channel.isOnline(), false);
  const outcome = env.bridge.stop("hotkey"); // must not throw, hang, or need the channel
  assert.equal(outcome.panic, false);
  assert.equal(typeof outcome.stoppedTaskId, "object"); // null: no task was running
});

// ---------------------------------------------------------------- indicator
test("indicator: viewing shows before capture executes; controlling during input; idle after", async (t) => {
  const native = fakeNative();
  const events = [];
  const env = makeEnv(t, native);
  enable(env);
  grant(env, "observe:screen");
  grant(env, "observe");
  grant(env, "control:fixture.app");
  const originalCapture = native.capture.bind(native);
  let releaseCapture;
  native.capture = async () => {
    events.push("native:capture");
    await new Promise((r) => {
      releaseCapture = r;
    });
    return originalCapture();
  };
  const withIndicator = createBridge({
    policy: env.policy,
    journal: env.journal,
    native,
    onIndicatorChange: (state) => events.push(`indicator:${state}`),
  });
  const running = withIndicator.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.display.capture", args: {} }],
  });
  await sleep(20);
  assert.equal(withIndicator.getIndicator(), "viewing");
  releaseCapture();
  const result = await running;
  assert.equal(result.status, "completed");
  assert.equal(withIndicator.getIndicator(), "idle");
  assert.ok(
    events.indexOf("indicator:viewing") < events.indexOf("native:capture"),
    "indicator precedes the observing verb",
  );

  let releaseInput;
  native.input = async () => {
    await new Promise((r) => {
      releaseInput = r;
    });
  };
  const running2 = withIndicator.runTask({
    taskId: "t2",
    steps: [
      { verb: "bridge.window.list", args: {} },
      { verb: "bridge.input.click", args: { windowHandle: "win1", x: 5, y: 5 } },
    ],
  });
  await sleep(20);
  assert.equal(withIndicator.getIndicator(), "controlling");
  releaseInput();
  await running2;
  assert.equal(withIndicator.getIndicator(), "idle");
});

// ---------------------------------------------------------------- channel
test("channel: in-flight state is reported before the stream opens; results sync via the outbox", async (t) => {
  const env = makeEnv(t);
  enable(env);
  grant(env, "observe");
  const order = [];
  let streamFrame = null;
  let failPosts = true;
  const transport = async (route, body, onFrame) => {
    order.push(route);
    if (route.endsWith("/stream")) {
      streamFrame = onFrame;
      return new Promise(() => {});
    } // stream stays open
    if (failPosts && !route.endsWith("/report")) throw new Error("down");
    if (route.endsWith("/report")) {
      order.push(`report:${JSON.stringify(body.inFlight)}`);
      return {};
    }
    return {};
  };
  const channel = createChannel({
    transport,
    journal: env.journal,
    deviceId: "dev-1",
    getInFlight: () => env.bridge.getInFlight(),
    onTask: (task) => env.bridge.runTask(task),
    schedule: () => 0,
    unschedule: () => {},
  });
  env.bridge.attachChannel(channel);

  // A task that parks when the channel drops mid-run.
  let online = true;
  const flaky = {
    isOnline: () => online,
    getState: () => "online",
    ack: async () => true,
    notifyStop: async () => true,
    deliverResult: async () => {
      online = false;
      return true;
    },
  };
  env.bridge.attachChannel(flaky);
  const parked = await env.bridge.runTask({
    taskId: "park-1",
    steps: [
      { verb: "bridge.display.list", args: {} },
      { verb: "bridge.display.list", args: {} },
    ],
  });
  assert.equal(parked.status, "parked");
  assert.equal(env.bridge.getInFlight()[0].status, "parked");

  env.bridge.attachChannel(channel);
  await channel.connectOnce();
  assert.ok(
    order.indexOf("/api/desktop/bridge/report") < order.indexOf("/api/desktop/bridge/stream"),
    "report precedes stream",
  );
  assert.ok(
    order.some((line) => line.includes("park-1")),
    "the parked task was reported in flight",
  );

  // Stream-delivered task executes through the bridge.
  streamFrame({
    type: "task",
    task: { taskId: "remote-1", steps: [{ verb: "bridge.display.list", args: {} }] },
  });
  await sleep(30);
  assert.ok(verbEntries(env, "bridge.display.list").some((e) => e.taskId === "remote-1"));

  // Failed deliveries stay in the outbox and sync when posts recover.
  failPosts = true;
  assert.equal(
    await channel.deliverResult({ taskId: "x", stepIndex: 0, outcome: "success", summary: "s" }),
    false,
  );
  failPosts = false;
  const synced = await channel.syncJournal();
  assert.ok(synced > 0);
  assert.equal(env.journal.pendingSync("dev-1").length, 0);
});

test("channel: a server-sent stop reaches the local stop path", async (t) => {
  const env = makeEnv(t);
  enable(env);
  const channel = createChannel({
    transport: async () => ({}),
    journal: env.journal,
    deviceId: "dev",
    onTask: async () => {},
    onRemoteStop: () => env.bridge.stop("server"),
    schedule: () => 0,
    unschedule: () => {},
  });
  env.bridge.attachChannel(channel);
  channel.handleFrame({ type: "stop" });
  assert.ok(env.journal.readAll().some((e) => e.kind === "stop" && e.summary.includes("server")));
});

// ---------------------------------------------------------------- native honesty
test("native: the null adapter reports nothing available and refuses every call", async () => {
  const native = createNullNative("win32");
  const probe = await native.probe();
  assert.ok(Object.values(probe.available).every((v) => v === false));
  assert.equal(probe.observeLimited, true);
  await assert.rejects(
    native.capture({}),
    (error) => error.code === "BRIDGE_CAPABILITY_UNAVAILABLE",
  );
  await assert.rejects(native.listDisplays(), (error) => error instanceof BridgeCapabilityError);
});

test("native: with the null adapter, granted verbs report unavailable instead of faking success", async (t) => {
  const env = makeEnv(t, createNullNative());
  enable(env);
  grant(env, "observe:screen");
  const result = await env.bridge.runTask({
    taskId: "t1",
    steps: [{ verb: "bridge.display.capture", args: {} }],
  });
  assert.equal(result.status, "completed-with-failures");
  const entry = verbEntries(env, "bridge.display.capture")[0];
  assert.equal(entry.outcome, "unavailable");
});

test("bridge: elevation tooling is named only inside refusal logic, never as an execution path", () => {
  const dir = __dirname;
  for (const file of [
    "bridge.js",
    "bridge-policy.js",
    "bridge-journal.js",
    "bridge-native.js",
    "bridge-channel.js",
    "bridge-electron.js",
  ]) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const line of source.split("\n")) {
      if (/runas|ShellExecute|AuthorizationExecuteWithPrivileges/.test(line)) {
        assert.ok(
          /ELEVATION|refus|elevation/i.test(line),
          `${file} names an elevation tool outside refusal logic: ${line.trim()}`,
        );
      }
    }
    assert.equal(
      /child_process/.test(source) && file !== "bridge.js",
      false,
      "only bridge.js spawns processes (argv-only terminal)",
    );
  }
});
