// Protocol tests for orba-native. These run wherever the add-on has
// been built (npm run build) and exercise the layers that are
// platform-independent BY DESIGN: JSON parsing/serialization,
// argument validation (which must run before any platform call),
// envelope shapes and error codes. On a non-Windows build every
// capability is honestly unavailable, so a call that passes
// validation must end at capability-unavailable — never at a
// validation error, never at a fake success.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ADDON_PATH = path.join(__dirname, "..", "build", "Release", "orba_native.node");

function loadAddon(t) {
  if (!fs.existsSync(ADDON_PATH)) {
    t.skip("orba_native.node not built; run `npm run build` in native/windows first");
    return null;
  }
  return require(ADDON_PATH);
}

async function call(t, method, args) {
  const addon = loadAddon(t);
  if (!addon) return null;
  const raw = await addon.call(
    method,
    typeof args === "string" ? args : JSON.stringify(args ?? {}),
  );
  return JSON.parse(raw);
}

test("protocol: version and probe envelope", async (t) => {
  const addon = loadAddon(t);
  if (!addon) return;
  assert.equal(addon.protocolVersion, 1);
  const res = await call(t, "probe", {});
  assert.equal(res.ok, true);
  assert.equal(typeof res.result.platform, "string");
  assert.deepEqual(Object.keys(res.result.available).sort(), [
    "appLaunch",
    "appList",
    "axSnapshot",
    "capture",
    "displayList",
    "focusInfo",
    "input",
    "windowFocus",
    "windowList",
  ]);
  if (process.platform !== "win32") {
    // The stub platform: every capability honestly unavailable.
    assert.ok(Object.values(res.result.available).every((v) => v === false));
    assert.equal(res.result.observeLimited, true);
  }
});

test("protocol: unknown method and malformed JSON are structured errors", async (t) => {
  const unknown = await call(t, "window.explode", {});
  if (!unknown) return;
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "unknown-method");
  const malformed = await call(t, "probe", "{not json");
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, "invalid-arguments");
  const trailing = await call(t, "probe", "{} extra");
  assert.equal(trailing.error.code, "invalid-arguments");
});

test("protocol: strict keys — unexpected arguments are refused", async (t) => {
  const res = await call(t, "probe", { surprise: 1 });
  if (!res) return;
  assert.equal(res.error.code, "invalid-arguments");
  const res2 = await call(t, "input", {
    kind: "click",
    windowHandle: "win:1",
    x: 1,
    y: 2,
    shell: "rm -rf",
  });
  assert.equal(res2.error.code, "invalid-arguments");
});

test("protocol: chord grammar matches the bridge dispatcher", async (t) => {
  const bad = await call(t, "input", {
    kind: "key",
    windowHandle: "win:1",
    chord: "Control+Banana",
  });
  if (!bad) return;
  assert.equal(bad.error.code, "invalid-arguments");
  const bad2 = await call(t, "input", {
    kind: "key",
    windowHandle: "win:1",
    chord: "Enter+Control",
  });
  assert.equal(bad2.error.code, "invalid-arguments");
  const bad3 = await call(t, "input", {
    kind: "key",
    windowHandle: "win:1",
    chord: "Control+",
    action: "tap",
  });
  assert.equal(bad3.error.code, "invalid-arguments");
  if (process.platform !== "win32") {
    const good = await call(t, "input", {
      kind: "key",
      windowHandle: "win:1",
      chord: "Control+Shift+Enter",
    });
    assert.equal(good.error.code, "capability-unavailable");
  }
});

test("protocol: input validation — kinds, buttons, caps, unicode text", async (t) => {
  const badKind = await call(t, "input", { kind: "teleport", windowHandle: "win:1" });
  if (!badKind) return;
  assert.equal(badKind.error.code, "invalid-arguments");
  const badButton = await call(t, "input", {
    kind: "click",
    windowHandle: "win:1",
    x: 0,
    y: 0,
    button: "fourth",
  });
  assert.equal(badButton.error.code, "invalid-arguments");
  const badPoint = await call(t, "input", { kind: "click", windowHandle: "win:1", x: 1e9, y: 0 });
  assert.equal(badPoint.error.code, "invalid-arguments");
  const badScroll = await call(t, "input", {
    kind: "scroll",
    windowHandle: "win:1",
    deltaY: 99999,
  });
  assert.equal(badScroll.error.code, "invalid-arguments");
  const emptyText = await call(t, "input", { kind: "type", windowHandle: "win:1", text: "" });
  assert.equal(emptyText.error.code, "invalid-arguments");
  if (process.platform !== "win32") {
    // Unicode (accents + astral-plane surrogate pairs) must survive
    // the JSON layer intact and reach the capability check.
    const unicode = await call(t, "input", {
      kind: "type",
      windowHandle: "win:1",
      text: "héllo 😀 ünïcode",
    });
    assert.equal(unicode.error.code, "capability-unavailable");
  }
});

test("protocol: ax.snapshot bounds", async (t) => {
  const bad = await call(t, "ax.snapshot", { windowHandle: "win:1", maxNodes: 99999 });
  if (!bad) return;
  assert.equal(bad.error.code, "invalid-arguments");
  const bad2 = await call(t, "ax.snapshot", { windowHandle: "win:1", maxNodes: 2.5 });
  assert.equal(bad2.error.code, "invalid-arguments");
  if (process.platform !== "win32") {
    const good = await call(t, "ax.snapshot", { windowHandle: "win:1", maxNodes: 10 });
    assert.equal(good.error.code, "capability-unavailable");
  }
});

test("protocol: job argument validation precedes the platform", async (t) => {
  const badPid = await call(t, "job.assign", { job: "job:1", pid: -3 });
  if (!badPid) return;
  assert.equal(badPid.error.code, "invalid-arguments");
  const badPid2 = await call(t, "job.assign", { job: "job:1", pid: 1.5 });
  assert.equal(badPid2.error.code, "invalid-arguments");
  const badJob = await call(t, "job.terminate", { job: "" });
  assert.equal(badJob.error.code, "invalid-arguments");
  if (process.platform !== "win32") {
    const good = await call(t, "job.assign", { job: "job:1", pid: 1234 });
    assert.equal(good.error.code, "capability-unavailable");
  }
});

test("protocol: input.release is honest when nothing can be held", async (t) => {
  const res = await call(t, "input.release", { held: ["key:Control+Enter"] });
  if (!res) return;
  if (process.platform !== "win32") {
    assert.equal(res.ok, true);
    assert.deepEqual(res.result.released, []);
  }
  const bad = await call(t, "input.release", { held: "not-an-array" });
  assert.equal(bad.error.code, "invalid-arguments");
});
