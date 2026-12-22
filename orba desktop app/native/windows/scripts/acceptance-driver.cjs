// Acceptance driver for the orba-native Windows layer. Run by
// Invoke-Acceptance.ps1; can also be run directly:
//
//   node acceptance-driver.cjs [--addon <path>]
//
// Exercises the REAL add-on against the REAL desktop: probe,
// display/window/app enumeration, an accessibility snapshot of the
// fixture window, the credential-field determination the bridge's
// input.type depends on, typing into the fixture's plain field and
// reading the value back through UIA, Job Object containment of a
// live process, and held-input release.
//
// Prints one JSON document: { checks: [{ id, name, status, detail }],
// summary }. status is pass | fail | skip | not-run. Exit code is 1
// when any check fails, 2 when the driver cannot run at all (wrong
// platform, add-on missing). Nothing here fakes a result: a check
// that cannot be performed says so.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function addonCandidates() {
  const explicit = process.argv.includes("--addon")
    ? process.argv[process.argv.indexOf("--addon") + 1]
    : null;
  return [
    explicit,
    path.join(__dirname, "..", "build", "node", "orba_native.node"),
    path.join(__dirname, "..", "build", "Release", "orba_native.node"),
  ].filter(Boolean);
}

async function main() {
  const checks = [];
  const record = (id, name, status, detail) => {
    checks.push({ id, name, status, detail });
    console.log(`[${status}] ${name} — ${detail}`);
  };

  if (process.platform !== "win32") {
    console.log(
      JSON.stringify({ fatal: "acceptance driver requires Windows", platform: process.platform }),
    );
    process.exit(2);
  }
  const addonPath = addonCandidates().find((p) => fs.existsSync(p));
  if (!addonPath) {
    console.log(
      JSON.stringify({ fatal: "orba_native.node not found; run Install-And-Build.ps1 first" }),
    );
    process.exit(2);
  }
  const addon = require(addonPath);

  async function call(method, args = {}) {
    const envelope = JSON.parse(await addon.call(method, JSON.stringify(args)));
    if (!envelope.ok) {
      const e = new Error(envelope.error.message);
      e.code = envelope.error.code;
      throw e;
    }
    return envelope.result;
  }

  // 1. Probe ------------------------------------------------------------
  let probe;
  try {
    probe = await call("probe");
    const expected = [
      "displayList",
      "windowList",
      "focusInfo",
      "axSnapshot",
      "appList",
      "appLaunch",
      "windowFocus",
      "input",
    ];
    const missing = expected.filter((k) => probe.available[k] !== true);
    if (probe.platform !== "win32") throw new Error(`platform is ${probe.platform}`);
    if (missing.length) throw new Error(`capabilities missing: ${missing.join(", ")}`);
    if (probe.available.capture !== false)
      throw new Error("capture must be false in v1 (desktopCapturer provides it)");
    record(
      "probe",
      "Probe reports the Windows capability set",
      "pass",
      "all native capabilities true; capture honestly false (Electron layer provides it)",
    );
  } catch (e) {
    record("probe", "Probe reports the Windows capability set", "fail", e.message);
  }

  // 2. Displays -----------------------------------------------------------
  let displays = [];
  try {
    displays = (await call("display.list")).displays;
    if (!displays.length) throw new Error("no displays reported");
    if (!displays.every((d) => d.bounds.width > 0 && d.bounds.height > 0))
      throw new Error("a display has empty bounds");
    record(
      "display-list",
      "Display enumeration",
      "pass",
      `${displays.length} display(s), first scale factor ${displays[0].scaleFactor}`,
    );
  } catch (e) {
    record("display-list", "Display enumeration", "fail", e.message);
  }

  // 3. Windows ------------------------------------------------------------
  let windows = [];
  try {
    windows = (await call("window.list")).windows;
    if (!windows.length) throw new Error("no windows reported");
    record("window-list", "Window enumeration", "pass", `${windows.length} titled window(s)`);
  } catch (e) {
    record("window-list", "Window enumeration", "fail", e.message);
  }

  // 4/5. Apps ---------------------------------------------------------------
  try {
    const running = (await call("app.list", { kind: "running" })).apps;
    if (!running.length) throw new Error("no running apps reported");
    record(
      "app-list-running",
      "Running-app enumeration",
      "pass",
      `${running.length} app(s), e.g. ${running[0].name}`,
    );
  } catch (e) {
    record("app-list-running", "Running-app enumeration", "fail", e.message);
  }
  try {
    const installed = (await call("app.list", { kind: "installed" })).apps;
    if (!installed.length) throw new Error("no installed apps reported");
    record(
      "app-list-installed",
      "Installed-app enumeration (AppsFolder)",
      "pass",
      `${installed.length} app(s)`,
    );
  } catch (e) {
    record("app-list-installed", "Installed-app enumeration (AppsFolder)", "fail", e.message);
  }

  // 6-9. Fixture-driven checks ----------------------------------------------
  // Elevated-fixture mode: when the fixture was started from an
  // administrator terminal (ORBA_FIXTURE_ELEVATED=1) and this driver
  // runs at normal integrity, every interaction with the fixture
  // window must be refused with target-elevated BEFORE any input is
  // synthesized (design §8). The fixture checks below are replaced
  // by that single assertion.
  const elevatedFixture = process.env.ORBA_FIXTURE_ELEVATED === "1";
  const fixture = windows.find((w) => (w.title || "").includes("Orba Acceptance Fixture"));
  if (fixture && elevatedFixture) {
    try {
      await call("window.focus", { windowHandle: fixture.handle });
      record(
        "elevated-target",
        "Refusal against a higher-integrity (administrator) target window",
        "fail",
        "window.focus succeeded against a higher-integrity target; the UIPI refusal did not fire",
      );
    } catch (e) {
      if (e.code === "target-elevated") {
        record(
          "elevated-target",
          "Refusal against a higher-integrity (administrator) target window",
          "pass",
          `focus refused with target-elevated: ${e.message}`,
        );
      } else {
        record(
          "elevated-target",
          "Refusal against a higher-integrity (administrator) target window",
          "fail",
          `unexpected error: ${e.code || ""} ${e.message}`,
        );
      }
    }
    for (const [id, name] of [
      ["ax-snapshot", "Accessibility snapshot of the fixture window"],
      ["credential-detection", "Credential-field determination (fixture password box)"],
      ["type-and-verify", "Typing into the fixture plain field, verified via UIA value"],
    ]) {
      record(
        id,
        name,
        "skip",
        "fixture is running at a higher integrity level in this run; these run in the normal acceptance pass",
      );
    }
  } else if (!fixture) {
    for (const [id, name] of [
      ["ax-snapshot", "Accessibility snapshot of the fixture window"],
      ["credential-detection", "Credential-field determination (fixture password box)"],
      ["type-and-verify", "Typing into the fixture plain field, verified via UIA value"],
    ]) {
      record(
        id,
        name,
        "skip",
        "fixture window not open; Invoke-Acceptance.ps1 starts it, or open fixtures/PasswordFieldFixture.ps1 first",
      );
    }
  } else {
    let nodes = [];
    try {
      nodes = (await call("ax.snapshot", { windowHandle: fixture.handle, maxNodes: 200 })).nodes;
      if (!nodes.length) throw new Error("snapshot returned no nodes");
      record(
        "ax-snapshot",
        "Accessibility snapshot of the fixture window",
        "pass",
        `${nodes.length} node(s)`,
      );
    } catch (e) {
      record("ax-snapshot", "Accessibility snapshot of the fixture window", "fail", e.message);
    }

    try {
      await call("window.focus", { windowHandle: fixture.handle });
      await sleep(500);
      const info = await call("window.focusInfo");
      if (!info.field) throw new Error("no focused field reported");
      if (info.field.isCredential !== true) {
        throw new Error(
          "the fixture password box was not determined to be a credential field (bridge.input.type relies on this)",
        );
      }
      record(
        "credential-detection",
        "Credential-field determination (fixture password box)",
        "pass",
        `focused field role=${info.field.role}, isCredential=true; bridge.input.type would refuse here`,
      );
    } catch (e) {
      record(
        "credential-detection",
        "Credential-field determination (fixture password box)",
        "fail",
        e.message,
      );
    }

    try {
      const notesNode = nodes.find((n) => n.role === "edit" && n.text === "acceptance-notes");
      if (!notesNode) throw new Error("fixture notes field not found in the snapshot");
      if (!fixture.bounds)
        throw new Error("fixture window bounds unavailable for coordinate conversion");
      // Snapshot centres are screen-absolute; the input protocol
      // takes window-relative points (design §3).
      const relX = notesNode.x - fixture.bounds.x;
      const relY = notesNode.y - fixture.bounds.y;
      await call("input", {
        kind: "click",
        windowHandle: fixture.handle,
        x: relX,
        y: relY,
        button: "left",
      });
      await sleep(300);
      const marker = `orba-acceptance-${Date.now().toString(36)}`;
      await call("input", { kind: "type", windowHandle: fixture.handle, text: marker });
      await sleep(300);
      const after = (await call("ax.snapshot", { windowHandle: fixture.handle, maxNodes: 200 }))
        .nodes;
      const filled = after.find((n) => n.role === "edit" && n.text === "acceptance-notes");
      if (!filled || !(filled.value || "").includes(marker)) {
        throw new Error("typed text not found in the field value afterwards");
      }
      record(
        "type-and-verify",
        "Typing into the fixture plain field, verified via UIA value",
        "pass",
        `typed marker read back from the field: ${marker}`,
      );
    } catch (e) {
      record(
        "type-and-verify",
        "Typing into the fixture plain field, verified via UIA value",
        "fail",
        e.message,
      );
    }
  }

  // 10. Job Object containment ----------------------------------------------
  try {
    const child = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore" });
    await sleep(300);
    if (!child.pid) throw new Error("fixture process did not start");
    const job = (await call("job.create")).job;
    await call("job.assign", { job, pid: child.pid });
    await call("job.terminate", { job });
    let dead = false;
    for (let i = 0; i < 30 && !dead; i++) {
      await sleep(100);
      try {
        process.kill(child.pid, 0);
      } catch {
        dead = true;
      }
    }
    await call("job.close", { job });
    if (!dead) {
      child.kill("SIGKILL");
      throw new Error("process survived job termination");
    }
    record(
      "job-containment",
      "Job Object containment kills an assigned live process",
      "pass",
      `ping -t (pid ${child.pid}) terminated via its job`,
    );
  } catch (e) {
    record(
      "job-containment",
      "Job Object containment kills an assigned live process",
      "fail",
      e.message,
    );
  }

  // 11. Held-input release ------------------------------------------------------
  try {
    const target = fixture ?? windows[0];
    if (!target) throw new Error("no window available");
    await call("window.focus", { windowHandle: target.handle });
    await call("input", {
      kind: "key",
      windowHandle: target.handle,
      chord: "Shift",
      action: "press",
    });
    const released = (await call("input.release", { held: ["key:Shift"] })).released;
    if (!released.includes("key:Shift")) throw new Error("release did not report the held chord");
    record(
      "input-release",
      "Held input is released on demand (global-stop primitive)",
      "pass",
      `released: ${released.join(", ")}`,
    );
  } catch (e) {
    record(
      "input-release",
      "Held input is released on demand (global-stop primitive)",
      "fail",
      e.message,
    );
  }

  // 12. Higher-integrity target --------------------------------------------------
  if (!checks.some((c) => c.id === "elevated-target")) {
    record(
      "elevated-target",
      "Refusal against a higher-integrity (administrator) target window",
      "not-run",
      "not covered by this run: start the fixture from an administrator terminal and re-run the driver with ORBA_FIXTURE_ELEVATED=1 (WINDOWS-NATIVE-PLAN.md §5.4)",
    );
  }

  const summary = {
    pass: checks.filter((c) => c.status === "pass").length,
    fail: checks.filter((c) => c.status === "fail").length,
    skip: checks.filter((c) => c.status === "skip").length,
    notRun: checks.filter((c) => c.status === "not-run").length,
  };
  console.log(
    JSON.stringify({ generatedAt: new Date().toISOString(), addonPath, checks, summary }, null, 2),
  );
  process.exit(summary.fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.log(JSON.stringify({ fatal: e.message }));
  process.exit(2);
});
