// Computer-use bridge: verb dispatcher, task executor, global stop
// and activity indicator (COMPUTER-USE-DESIGN.md §3, §6, §7).
//
// Every task step passes, in order: allowlist check -> argument
// validation -> idempotency check -> execution-time policy
// authorization (bridge-policy.js; server permissions are never
// consulted) -> native execution (bridge-native.js) -> journal
// (bridge-journal.js). A step that fails any gate is refused and
// journaled as refused; nothing is reported as done that was not.
//
// The global stop is local-first: it touches only local state
// (stop flag, terminal process trees, held input, task grants) and
// works with the backend unreachable. The channel is notified on a
// best-effort basis only.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");

const TEXT_CAP = 4096;
const OUTPUT_CAP = 64 * 1024;
const ELEVATION_TOOLS = new Set(["sudo", "runas", "pkexec", "doas", "su"]);
const KEY_NAMES = new Set([
  "Enter",
  "Escape",
  "Tab",
  "Space",
  "Backspace",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);
const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "COMSPEC",
  "PATHEXT",
];

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function isString(v, max) {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

function validateChord(chord) {
  if (!isString(chord, 64)) return false;
  const parts = chord.split("+");
  if (parts.length > 5) return false;
  const key = parts[parts.length - 1];
  if (!KEY_NAMES.has(key) && !MODIFIERS.has(key) && !/^[a-zA-Z0-9]$/.test(key)) return false;
  return parts.slice(0, -1).every((p) => MODIFIERS.has(p));
}

function createBridge(options) {
  const policy = options?.policy;
  const journal = options?.journal;
  const native = options?.native;
  if (!policy || !journal || !native)
    throw new Error("Bridge requires policy, journal and native layer.");
  const pickProvider = typeof options.pickProvider === "function" ? options.pickProvider : null;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const onIndicatorChange =
    typeof options.onIndicatorChange === "function" ? options.onIndicatorChange : () => {};
  const killGraceMs = typeof options.killGraceMs === "number" ? options.killGraceMs : 1500;

  let channel = null;
  let activeTask = null;
  const inFlight = new Map(); // taskId -> { taskId, runId, status, currentStep }
  const heldInput = new Set();
  const termChildren = new Set();
  const stopTimes = [];
  let stopLatch = false;
  const counters = { viewing: 0, controlling: 0 };
  let indicator = "idle";

  // --- Indicator ---------------------------------------------------------
  function computeIndicator() {
    if (stopLatch) return "idle";
    if (counters.controlling > 0) return "controlling";
    if (counters.viewing > 0) return "viewing";
    return "idle";
  }
  function refreshIndicator() {
    const next = computeIndicator();
    if (next !== indicator) {
      indicator = next;
      onIndicatorChange(next);
    }
  }
  function bump(kind, delta) {
    if (kind === "viewing" || kind === "controlling") {
      counters[kind] = Math.max(0, counters[kind] + delta);
      refreshIndicator();
    }
  }
  function getIndicator() {
    return indicator;
  }

  // --- Path discipline for fs verbs ---------------------------------------
  // Targets are root-relative. The resolved path must stay inside the
  // granted root after canonicalization; a symlink anywhere in the
  // existing chain that escapes the root is a refusal.
  function resolveFsTarget(root, relPath) {
    if (!isString(relPath, 1000) || path.isAbsolute(relPath)) return { error: "invalid-path" };
    const resolved = path.resolve(root.path, relPath);
    if (resolved !== root.path && !resolved.startsWith(root.path + path.sep))
      return { error: "path-escape" };
    let existing = resolved;
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    let real;
    try {
      real = fs.realpathSync(existing);
    } catch {
      return { error: "invalid-path" };
    }
    if (real !== root.path && !real.startsWith(root.path + path.sep))
      return { error: "symlink-escape" };
    if (existing === resolved) {
      try {
        if (fs.lstatSync(resolved).isSymbolicLink()) return { error: "symlink-escape" };
      } catch {
        /* raced away */
      }
    }
    return { resolved, relative: path.relative(root.path, resolved).split(path.sep).join("/") };
  }

  function rootFor(args) {
    const root = typeof args.rootId === "string" ? policy.getRoot(args.rootId) : null;
    return root;
  }

  function windowApp(ctx, args) {
    if (!isString(args.windowHandle, 200)) return null;
    return ctx.windows.get(args.windowHandle) ?? null;
  }

  // --- Verb table -----------------------------------------------------------
  // scopeFor returns the canonical (scopeClass, scopeValue) the policy
  // store judges; run performs the native/local work and returns
  // { summary, data? }. Validation failures throw {refusal} errors.
  function refusal(reason) {
    return Object.assign(new Error(reason), { refusal: reason });
  }

  const VERBS = {
    "bridge.display.list": {
      risk: "observe",
      indicator: "viewing",
      keys: [],
      scopeFor: () => ({ scopeClass: "observe", scopeValue: "" }),
      run: async () => {
        const displays = await native.listDisplays();
        return { summary: `${displays.length} display(s) available`, data: { displays } };
      },
    },
    "bridge.display.capture": {
      risk: "observe",
      indicator: "viewing",
      keys: ["displayId", "windowHandle", "maxDimension"],
      scopeFor: () => ({ scopeClass: "observe:screen", scopeValue: "" }),
      run: async (ctx, args) => {
        const shot = await native.capture(args);
        ctx.observations.set(shot.handle, {
          width: shot.width,
          height: shot.height,
          byteLength: shot.byteLength,
        });
        return {
          summary: `Captured ${shot.width}x${shot.height} (${shot.byteLength} bytes)`,
          data: { handle: shot.handle, width: shot.width, height: shot.height },
        };
      },
    },
    "bridge.window.list": {
      risk: "observe",
      indicator: "viewing",
      keys: [],
      scopeFor: () => ({ scopeClass: "observe", scopeValue: "" }),
      run: async (ctx) => {
        const windows = await native.listWindows();
        for (const w of windows) ctx.windows.set(w.handle, w.appId);
        return {
          summary: `${windows.length} window(s) open`,
          data: {
            windows: windows.map((w) => ({ handle: w.handle, appId: w.appId, title: w.title })),
          },
        };
      },
    },
    "bridge.window.focusInfo": {
      risk: "observe",
      indicator: "viewing",
      keys: [],
      scopeFor: () => ({ scopeClass: "observe", scopeValue: "" }),
      run: async (ctx) => {
        const info = await native.focusInfo();
        if (info?.windowHandle) ctx.windows.set(info.windowHandle, info.appId);
        return {
          summary: `Focused window belongs to ${info?.appId ?? "an unknown app"}`,
          data: { windowHandle: info?.windowHandle ?? null, appId: info?.appId ?? null },
        };
      },
    },
    "bridge.ax.snapshot": {
      risk: "observe",
      indicator: "viewing",
      keys: ["windowHandle", "maxNodes"],
      scopeFor: () => ({ scopeClass: "observe:accessibility", scopeValue: "" }),
      run: async (ctx, args) => {
        if (!isString(args.windowHandle, 200)) throw refusal("invalid-arguments");
        const nodes = await native.axSnapshot({
          windowHandle: args.windowHandle,
          maxNodes: args.maxNodes,
        });
        // Accessibility text is untrusted observation data in every
        // payload that leaves this process (design §10).
        const labelled = (Array.isArray(nodes) ? nodes : []).map((n) => ({
          role: String(n?.role ?? ""),
          text: { value: String(n?.text ?? "").slice(0, 500), trust: "untrusted-observation" },
        }));
        return {
          summary: `Accessibility snapshot with ${labelled.length} node(s)`,
          data: { nodes: labelled },
        };
      },
    },
    "bridge.app.list": {
      risk: "observe",
      indicator: "viewing",
      keys: ["kind"],
      scopeFor: () => ({ scopeClass: "observe", scopeValue: "" }),
      run: async (ctx, args) => {
        const kind = args.kind === undefined ? "running" : args.kind;
        if (!["running", "installed"].includes(kind)) throw refusal("invalid-arguments");
        const apps = await native.listApps(kind);
        return { summary: `${apps.length} ${kind} app(s)`, data: { apps } };
      },
    },
    "bridge.app.launch": {
      risk: "externally-visible",
      indicator: "controlling",
      keys: ["appId"],
      needsControl: true,
      requiresIdempotencyKey: true,
      scopeFor: (args) => {
        if (!isString(args.appId, 120)) throw refusal("invalid-arguments");
        return { scopeClass: `app:${args.appId}`, scopeValue: "" };
      },
      run: async (ctx, args) => {
        await native.launchApp(args.appId);
        return { summary: `Launched ${args.appId}` };
      },
    },
    "bridge.window.focus": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["windowHandle"],
      needsControl: true,
      scopeFor: (args, ctx) => {
        const appId = windowApp(ctx, args);
        if (!appId) throw refusal("unknown-window");
        return { scopeClass: `app:${appId}`, scopeValue: "" };
      },
      run: async (ctx, args) => {
        await native.focusWindow(args.windowHandle);
        return { summary: "Focused the requested window" };
      },
    },
    "bridge.input.click": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["windowHandle", "x", "y", "button"],
      needsControl: true,
      scopeFor: inputScope,
      run: async (ctx, args) => {
        validatePoint(args);
        await native.input({
          kind: "click",
          windowHandle: args.windowHandle,
          x: args.x,
          y: args.y,
          button: args.button ?? "left",
        });
        return { summary: "Clicked in the window" };
      },
    },
    "bridge.input.doubleClick": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["windowHandle", "x", "y", "button"],
      needsControl: true,
      scopeFor: inputScope,
      run: async (ctx, args) => {
        validatePoint(args);
        await native.input({
          kind: "doubleClick",
          windowHandle: args.windowHandle,
          x: args.x,
          y: args.y,
          button: args.button ?? "left",
        });
        return { summary: "Double-clicked in the window" };
      },
    },
    "bridge.input.type": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["windowHandle", "text"],
      needsControl: true,
      scopeFor: inputScope,
      run: async (ctx, args) => {
        if (!isString(args.text, TEXT_CAP)) throw refusal("invalid-arguments");
        // Credential-field refusal: typing is allowed only when the
        // native layer can positively report the focused field and
        // it is not a credential field. "Cannot tell" is a refusal.
        let info;
        try {
          info = await native.focusInfo();
        } catch {
          throw refusal("cannot-verify-field");
        }
        if (!info || !info.field) throw refusal("cannot-verify-field");
        if (info.field.isCredential) throw refusal("credential-field");
        await native.input({ kind: "type", windowHandle: args.windowHandle, text: args.text });
        return { summary: `Typed ${args.text.length} character(s)` };
      },
    },
    "bridge.input.key": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["windowHandle", "chord", "action"],
      needsControl: true,
      scopeFor: inputScope,
      run: async (ctx, args) => {
        if (!validateChord(args.chord)) throw refusal("invalid-arguments");
        const action = args.action === undefined ? "tap" : args.action;
        if (!["tap", "press", "release"].includes(action)) throw refusal("invalid-arguments");
        await native.input({
          kind: "key",
          windowHandle: args.windowHandle,
          chord: args.chord,
          action,
        });
        if (action === "press") heldInput.add(`key:${args.chord}`);
        if (action === "release") heldInput.delete(`key:${args.chord}`);
        return { summary: `Sent key ${args.chord} (${action})` };
      },
    },
    "bridge.input.scroll": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["windowHandle", "deltaX", "deltaY"],
      needsControl: true,
      scopeFor: inputScope,
      run: async (ctx, args) => {
        for (const k of ["deltaX", "deltaY"]) {
          if (args[k] !== undefined && (!Number.isFinite(args[k]) || Math.abs(args[k]) > 2000))
            throw refusal("invalid-arguments");
        }
        await native.input({
          kind: "scroll",
          windowHandle: args.windowHandle,
          deltaX: args.deltaX ?? 0,
          deltaY: args.deltaY ?? 0,
        });
        return { summary: "Scrolled in the window" };
      },
    },
    "bridge.fs.list": {
      risk: "observe",
      indicator: "viewing",
      keys: ["rootId", "path"],
      scopeFor: (args) => ({ scopeClass: `fs:${args.rootId}:read`, scopeValue: "" }),
      run: async (ctx, args) => {
        const root = rootFor(args);
        if (!root) throw refusal("unknown-root");
        const target = resolveFsTarget(root, args.path ?? ".");
        if (target.error) throw refusal(target.error);
        const entries = await fs.promises.readdir(target.resolved, { withFileTypes: true });
        const names = entries
          .slice(0, 500)
          .map((e) => ({ name: e.name.slice(0, 200), directory: e.isDirectory() }));
        return {
          summary: `${names.length} item(s) in ${target.relative || root.label}`,
          data: { entries: names },
        };
      },
    },
    "bridge.fs.read": {
      risk: "observe",
      indicator: "viewing",
      keys: ["rootId", "path", "maxBytes"],
      scopeFor: (args) => ({ scopeClass: `fs:${args.rootId}:read`, scopeValue: "" }),
      run: async (ctx, args) => {
        const root = rootFor(args);
        if (!root) throw refusal("unknown-root");
        const target = resolveFsTarget(root, args.path);
        if (target.error) throw refusal(target.error);
        const cap =
          typeof args.maxBytes === "number"
            ? Math.min(Math.max(1, args.maxBytes), 1024 * 1024)
            : 256 * 1024;
        const handle = await fs.promises.open(target.resolved, "r");
        try {
          const buffer = Buffer.alloc(cap);
          const { bytesRead } = await handle.read(buffer, 0, cap, 0);
          const content = buffer.subarray(0, bytesRead);
          const digest = createHash("sha256").update(content).digest("hex").slice(0, 12);
          const textLike = !content.includes(0);
          return {
            summary: `Read ${bytesRead} byte(s) from ${target.relative} (sha256 ${digest})`,
            data: textLike
              ? { encoding: "utf8", content: content.toString("utf8") }
              : { encoding: "base64", content: content.toString("base64") },
          };
        } finally {
          await handle.close();
        }
      },
    },
    "bridge.fs.write": {
      risk: "externally-visible",
      indicator: "controlling",
      keys: ["rootId", "path", "content"],
      needsControl: true,
      requiresIdempotencyKey: true,
      scopeFor: (args, ctx) => {
        const root = rootFor(args);
        if (!root) throw refusal("unknown-root");
        const target = resolveFsTarget(root, args.path);
        if (target.error) throw refusal(target.error);
        ctx.fsTarget = target;
        // Overwriting an existing file requires the task-scoped
        // grant to name that file (design §3); a new file is covered
        // by the root write scope.
        if (fs.existsSync(target.resolved)) {
          return {
            scopeClass: `fs:${args.rootId}:write`,
            scopeValue: target.relative,
            requireTaskGrant: true,
          };
        }
        return { scopeClass: `fs:${args.rootId}:write`, scopeValue: "" };
      },
      run: async (ctx, args) => {
        if (typeof args.content !== "string" || args.content.length > 1024 * 1024)
          throw refusal("invalid-arguments");
        const target = ctx.fsTarget;
        // Partial file + atomic rename, mode 0600 (media.js discipline).
        const partial = `${target.resolved}.orba-partial`;
        await fs.promises.writeFile(partial, args.content, { flag: "wx", mode: 0o600 });
        try {
          await fs.promises.rename(partial, target.resolved);
        } catch (error) {
          await fs.promises.rm(partial, { force: true }).catch(() => {});
          throw error;
        }
        const digest = createHash("sha256").update(args.content).digest("hex").slice(0, 12);
        return {
          summary: `Wrote ${Buffer.byteLength(args.content)} byte(s) to ${target.relative} (sha256 ${digest})`,
        };
      },
    },
    "bridge.fs.pick": {
      risk: "reversible",
      indicator: null,
      keys: ["kind"],
      scopeFor: () => ({ scopeClass: "user-mediated", scopeValue: "", userMediated: true }),
      run: async (ctx, args) => {
        if (!["file", "folder", "save"].includes(args.kind)) throw refusal("invalid-arguments");
        if (!pickProvider)
          throw Object.assign(new Error("No file picker is available."), {
            code: "BRIDGE_CAPABILITY_UNAVAILABLE",
          });
        const picked = await pickProvider(args.kind);
        if (!picked) return { summary: "The user cancelled the picker", data: { cancelled: true } };
        // The user choosing the path IS the authorization for it:
        // register it as a granted root and hand back the handle.
        const root = policy.addRoot(picked, undefined);
        return {
          summary: `The user selected ${root.label}`,
          data: { rootId: root.id, label: root.label },
        };
      },
    },
    "bridge.term.exec": {
      risk: "reversible",
      indicator: "controlling",
      keys: ["rootId", "argv", "cwd", "timeoutMs"],
      needsControl: true,
      scopeFor: (args) => ({ scopeClass: `term:${args.rootId}`, scopeValue: "" }),
      run: async (ctx, args) => runTerm(ctx, args),
    },
  };

  function inputScope(args, ctx) {
    const appId = windowApp(ctx, args);
    if (!appId) throw refusal("unknown-window");
    return { scopeClass: `control:${appId}`, scopeValue: "" };
  }

  function validatePoint(args) {
    if (
      !Number.isFinite(args.x) ||
      !Number.isFinite(args.y) ||
      Math.abs(args.x) > 100000 ||
      Math.abs(args.y) > 100000
    ) {
      throw refusal("invalid-arguments");
    }
    if (args.button !== undefined && !["left", "right", "middle"].includes(args.button))
      throw refusal("invalid-arguments");
  }

  async function runTerm(ctx, args) {
    const root = rootFor(args);
    if (!root) throw refusal("unknown-root");
    if (
      !Array.isArray(args.argv) ||
      args.argv.length < 1 ||
      args.argv.length > 32 ||
      !args.argv.every((a) => isString(a, 1024) && !a.includes("\0"))
    )
      throw refusal("invalid-arguments");
    const program = path
      .basename(args.argv[0])
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (ELEVATION_TOOLS.has(program)) throw refusal("elevation-tool");
    if (/powershell|pwsh/.test(program) && args.argv.some((a) => /runas/i.test(a)))
      throw refusal("elevation-tool");
    let cwd = root.path;
    if (args.cwd !== undefined) {
      const target = resolveFsTarget(root, args.cwd);
      if (target.error) throw refusal(target.error);
      cwd = target.resolved;
    }
    const timeoutMs =
      typeof args.timeoutMs === "number" ? Math.min(Math.max(100, args.timeoutMs), 600000) : 30000;
    const env = {};
    for (const name of ENV_ALLOWLIST)
      if (process.env[name] !== undefined) env[name] = process.env[name];
    const child = spawn(args.argv[0], args.argv.slice(1), {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const record = { child, program, job: null };
    termChildren.add(record);
    ctx.termRecords = ctx.termRecords ?? new Set();
    ctx.termRecords.add(record);
    // Job Object containment (design §6): when the native layer
    // offers job operations (the Windows add-on), the child joins a
    // per-exec job so termination takes the whole tree with an OS
    // guarantee and nothing in the tree can outlive the bridge.
    // Where the capability is absent the platform kill in killTree
    // remains the behaviour, unchanged.
    if (
      child.pid &&
      typeof native.createJob === "function" &&
      typeof native.assignProcessToJob === "function"
    ) {
      try {
        record.job = await native.createJob();
        await native.assignProcessToJob(record.job, child.pid);
      } catch {
        record.job = null;
      }
    }
    let out = "";
    let err = "";
    const collect = (chunk) => {
      out = (out + chunk).slice(-OUTPUT_CAP);
    };
    const collectErr = (chunk) => {
      err = (err + chunk).slice(-OUTPUT_CAP);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collectErr);
    try {
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          killTree(record);
          resolve({ timedOut: true });
        }, timeoutMs);
        child.on("error", (error) => {
          clearTimeout(timer);
          resolve({ spawnError: error.message });
        });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      const tail = (out + err).slice(-2000);
      if (result.spawnError)
        throw new Error(`The command could not be started: ${result.spawnError}`);
      const summary = result.timedOut
        ? `Ran ${program} — timed out and was terminated`
        : `Ran ${program} (exit ${result.code ?? `signal ${result.signal}`})`;
      return {
        summary,
        data: {
          exitCode: result.code ?? null,
          signal: result.signal ?? null,
          timedOut: result.timedOut === true,
          tail,
        },
      };
    } finally {
      termChildren.delete(record);
      ctx.termRecords.delete(record);
      if (record.job && typeof native.closeJob === "function") {
        // Closing the job handle is the containment backstop: with
        // kill-on-close semantics nothing in the job outlives it.
        Promise.resolve(native.closeJob(record.job)).catch(() => {});
        record.job = null;
      }
    }
  }

  function killTree(record) {
    const child = record.child;
    if (!child || child.killed || child.exitCode !== null) return;
    if (record.job && typeof native.terminateJob === "function") {
      // Job termination is the primary path; if the job call itself
      // fails, fall back to the platform kill rather than leaving a
      // tree running.
      Promise.resolve(native.terminateJob(record.job)).catch(() => platformKillTree(child));
      return;
    }
    platformKillTree(child);
  }

  function platformKillTree(child) {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          shell: false,
          stdio: "ignore",
        });
      } else {
        process.kill(-child.pid, "SIGTERM");
        setTimeout(() => {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* gone */
          }
        }, killGraceMs).unref?.();
      }
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* gone */
      }
    }
  }

  // --- Step execution ---------------------------------------------------------
  async function executeStep(ctx, step) {
    const startedAt = now();
    const verb = typeof step?.verb === "string" ? step.verb : "";
    const args = isObject(step?.args) ? step.args : {};
    const idempotencyKey = typeof step?.idempotencyKey === "string" ? step.idempotencyKey : null;
    const finish = (outcome, summary, extra = {}) => {
      journal.append({
        kind: extra.kind ?? "verb",
        taskId: ctx.taskId,
        runId: ctx.runId ?? null,
        verb,
        scopeClass: extra.scopeClass ?? null,
        scopeValue: extra.scopeValue ?? null,
        authRef: extra.authRef ?? null,
        idempotencyKey,
        outcome,
        durationMs: now() - startedAt,
        summary,
      });
      return {
        outcome,
        summary,
        ...(extra.data ? { data: extra.data } : {}),
        ...(extra.reason ? { reason: extra.reason } : {}),
      };
    };

    if (ctx.stopped)
      return finish("stopped", "The task was stopped before this step ran.", {
        kind: "verb-duplicate",
      });
    if (!policy.bridgeEnabled)
      return finish("refused", "The bridge is disabled on this device.", {
        reason: "bridge-disabled",
      });
    if (!policy.onboarded)
      return finish("refused", "Computer use has not been set up on this device.", {
        reason: "onboarding-required",
      });
    const def = VERBS[verb];
    if (!def)
      return finish("refused", `Unknown bridge verb: ${verb || "(none)"}`, {
        reason: "unknown-verb",
      });
    for (const key of Object.keys(args)) {
      if (!def.keys.includes(key))
        return finish("refused", `Unexpected argument for ${verb}: ${key}`, {
          reason: "invalid-arguments",
        });
    }
    if (def.requiresIdempotencyKey && !idempotencyKey) {
      return finish("refused", `${verb} requires an idempotency key.`, {
        reason: "idempotency-key-required",
      });
    }
    if (idempotencyKey) {
      const prior = journal.findByIdempotencyKey(idempotencyKey);
      if (prior && prior.outcome === "success") {
        // Duplicate delivery of an already-completed step: report the
        // recorded outcome, never re-execute the side effect.
        return finish("duplicate", prior.summary, {
          kind: "verb-duplicate",
          scopeClass: prior.scopeClass,
          scopeValue: prior.scopeValue,
          authRef: prior.authRef,
        });
      }
    }

    let scope;
    try {
      scope = def.scopeFor(args, ctx);
    } catch (error) {
      return finish("refused", `Refused: ${error.message}`, {
        reason: error.refusal ?? "invalid-arguments",
      });
    }
    let authRef = null;
    if (!scope.userMediated) {
      const decision = policy.authorize({
        scopeClass: scope.scopeClass,
        scopeValue: scope.scopeValue,
        taskId: ctx.taskId,
        needsControl: def.needsControl === true,
      });
      if (!decision.allowed) {
        return finish("refused", `No local grant covers ${verb} (${decision.reason}).`, {
          reason: decision.reason,
          scopeClass: scope.scopeClass,
          scopeValue: scope.scopeValue,
        });
      }
      if (scope.requireTaskGrant && decision.authRef?.mode !== "allow_task") {
        return finish("refused", "Overwriting this file requires a task grant naming the file.", {
          reason: "task-grant-required",
          scopeClass: scope.scopeClass,
          scopeValue: scope.scopeValue,
          authRef: decision.authRef,
        });
      }
      authRef = decision.authRef;
    }

    bump(def.indicator, +1); // the indicator shows before the verb executes
    try {
      const result = await def.run(ctx, args);
      if (ctx.stopped && verb === "bridge.term.exec" && result.data?.signal) {
        return finish("stopped", "Terminated by stop.", {
          scopeClass: scope.scopeClass,
          scopeValue: scope.scopeValue,
          authRef: authRef ?? null,
        });
      }
      return finish("success", result.summary, {
        scopeClass: scope.scopeClass,
        scopeValue: scope.scopeValue,
        authRef: authRef ?? null,
        data: result.data,
      });
    } catch (error) {
      if (error?.refusal)
        return finish("refused", `Refused: ${error.refusal}`, {
          reason: error.refusal,
          scopeClass: scope.scopeClass,
          scopeValue: scope.scopeValue,
          authRef: authRef ?? null,
        });
      if (error?.code === "BRIDGE_CAPABILITY_UNAVAILABLE") {
        return finish("unavailable", error.message, {
          reason: "capability-unavailable",
          scopeClass: scope.scopeClass,
          scopeValue: scope.scopeValue,
          authRef: authRef ?? null,
        });
      }
      if (ctx.stopped && verb === "bridge.term.exec")
        return finish("stopped", "Terminated by stop.", {
          scopeClass: scope.scopeClass,
          scopeValue: scope.scopeValue,
          authRef: authRef ?? null,
        });
      return finish("failed", `Failed: ${error?.message ?? "unknown error"}`, {
        reason: "execution-failed",
        scopeClass: scope.scopeClass,
        scopeValue: scope.scopeValue,
        authRef: authRef ?? null,
      });
    } finally {
      bump(def.indicator, -1);
    }
  }

  // --- Task lifecycle ------------------------------------------------------------
  function beginTask(task) {
    const ctx = {
      taskId: task.taskId,
      runId: typeof task.runId === "string" ? task.runId : null,
      conversationId: typeof task.conversationId === "string" ? task.conversationId : null,
      stopped: false,
      stopJournaled: false,
      windows: new Map(),
      observations: new Map(),
      termRecords: new Set(),
      fsTarget: null,
    };
    activeTask = ctx;
    stopLatch = false;
    inFlight.set(ctx.taskId, {
      taskId: ctx.taskId,
      runId: ctx.runId,
      status: "running",
      currentStep: 0,
    });
    journal.append({
      kind: "task",
      taskId: ctx.taskId,
      runId: ctx.runId,
      outcome: "begun",
      summary: `Task begun with ${Array.isArray(task.steps) ? task.steps.length : 0} step(s).`,
    });
    return ctx;
  }

  function endTask(ctx, status) {
    policy.endTaskGrants(ctx.taskId);
    inFlight.delete(ctx.taskId);
    if (activeTask === ctx) activeTask = null;
    if (!ctx.stopJournaled) {
      journal.append({
        kind: "task",
        taskId: ctx.taskId,
        runId: ctx.runId,
        outcome: status,
        summary: `Task ended: ${status}.`,
      });
    }
  }

  async function runTask(task) {
    if (!task || typeof task.taskId !== "string" || !task.taskId || !Array.isArray(task.steps)) {
      journal.append({
        kind: "task",
        taskId: null,
        outcome: "refused",
        summary: "Malformed task was refused.",
      });
      return { status: "refused", reason: "malformed-task" };
    }
    if (!policy.bridgeEnabled) {
      journal.append({
        kind: "task",
        taskId: task.taskId,
        runId: task.runId ?? null,
        outcome: "refused",
        summary: "Task refused: the bridge is disabled on this device.",
      });
      return { status: "refused", reason: "bridge-disabled" };
    }
    const ctx = beginTask(task);
    const offset = typeof task.stepOffset === "number" ? task.stepOffset : 0;
    let worst = "completed";
    let parked = false;
    try {
      for (let i = 0; i < task.steps.length; i++) {
        if (ctx.stopped) {
          worst = "stopped";
          break;
        }
        if (i > 0 && channel && !channel.isOnline()) {
          // Channel lost mid-task: park at the step boundary. The
          // task stays in flight; on reconnect its state is reported
          // before any new work is accepted.
          const record = inFlight.get(ctx.taskId);
          if (record) {
            record.status = "parked";
            record.currentStep = offset + i;
          }
          journal.append({
            kind: "task",
            taskId: ctx.taskId,
            runId: ctx.runId,
            outcome: "parked",
            summary: `Connection lost; task parked before step ${offset + i}.`,
          });
          parked = true;
          return { status: "parked", completedSteps: i };
        }
        const record = inFlight.get(ctx.taskId);
        if (record) record.currentStep = offset + i;
        if (channel) await channel.ack(ctx.taskId, offset + i, "started").catch(() => false);
        const result = await executeStep(ctx, task.steps[i]);
        if (channel) {
          await channel
            .deliverResult({
              taskId: ctx.taskId,
              stepIndex: offset + i,
              idempotencyKey:
                typeof task.steps[i]?.idempotencyKey === "string"
                  ? task.steps[i].idempotencyKey
                  : null,
              outcome: result.outcome,
              summary: result.summary,
              data: result.data ?? null,
            })
            .catch(() => false);
        }
        if (ctx.stopped) {
          worst = "stopped";
          break;
        }
        if (result.outcome === "refused") {
          worst = "refused";
          break;
        }
        if (result.outcome === "stopped") {
          worst = "stopped";
          break;
        }
        if (result.outcome === "failed" || result.outcome === "unavailable")
          worst = "completed-with-failures";
      }
    } finally {
      if (!parked) endTask(ctx, worst);
    }
    return { status: worst };
  }

  // --- Global stop ------------------------------------------------------------------
  // Local-first: every effect below is local state. The channel
  // notification is fire-and-forget; a hung or dead backend cannot
  // delay or prevent a stop.
  function stop(source = "local") {
    const at = now();
    stopTimes.push(at);
    while (stopTimes.length && at - stopTimes[0] > 2000) stopTimes.shift();
    const panic = stopTimes.length >= 3;
    stopLatch = true;

    const ctx = activeTask;
    let stoppedTaskId = null;
    if (ctx) {
      stoppedTaskId = ctx.taskId;
      ctx.stopped = true;
      policy.endTaskGrants(ctx.taskId);
      if (!ctx.stopJournaled) {
        ctx.stopJournaled = true;
        journal.append({
          kind: "task",
          taskId: ctx.taskId,
          runId: ctx.runId,
          outcome: "stopped",
          summary: `Task stopped via ${source}.`,
        });
      }
      const record = inFlight.get(ctx.taskId);
      if (record) record.status = "stopped";
    }
    for (const record of [...termChildren]) killTree(record);
    const held = [...heldInput];
    heldInput.clear();
    if (held.length) {
      Promise.resolve(native.releaseInput(held)).catch(() => {});
    }
    Promise.resolve(native.abortCapture?.()).catch(() => {});
    refreshIndicator();
    if (panic) {
      policy.setBridgeEnabled(false);
      journal.append({
        kind: "policy",
        outcome: "panic-disable",
        summary:
          "Triple stop: the bridge was disabled and refuses all tasks until re-enabled locally.",
      });
    }
    journal.append({
      kind: "stop",
      taskId: stoppedTaskId,
      outcome: panic ? "panic" : "stopped",
      summary: `Stop via ${source}${panic ? " (panic: bridge disabled)" : ""}.`,
    });
    if (channel) channel.notifyStop({ taskId: stoppedTaskId, source, panic }).catch(() => {});
    return { stoppedTaskId, panic, bridgeEnabled: policy.bridgeEnabled };
  }

  function attachChannel(chan) {
    channel = chan;
    return channel;
  }

  async function status() {
    const probe = await native.probe();
    return {
      enabled: policy.bridgeEnabled,
      onboarded: policy.onboarded,
      controlTierEnabled: policy.controlTierEnabled,
      indicator,
      nativeKind: native.kind,
      platform: native.platform,
      capabilities: probe.available,
      observeLimited: probe.observeLimited === true,
      channelState: channel ? channel.getState() : "offline",
      activeTaskId: activeTask?.taskId ?? null,
      policy: policy.summary(),
    };
  }

  return {
    executeStep,
    runTask,
    stop,
    status,
    attachChannel,
    getIndicator,
    getInFlight: () => [...inFlight.values()].map((r) => ({ ...r })),
    _verbs: Object.keys(VERBS),
    _heldInput: heldInput,
  };
}

module.exports = { createBridge };
