// Local policy store for the computer-use bridge (COMPUTER-USE-DESIGN.md §4).
//
// This store is deliberately SEPARATE from the server workspace
// permissions: server decisions are never consulted for local
// execution, and local grants never authorize server operations. The
// four-decision vocabulary (allow_once / allow_task /
// allow_persistent / deny) is shared with plan F2; the storage is not.
//
// The store lives in bridge-policy.json inside the app userData
// directory, written atomically (temp file + rename, the media.js
// download discipline). The only secret the bridge holds — the device
// pairing key — is never written to this JSON; it is held by the
// injected secretStore (Electron safeStorage in production) and only
// its fingerprint is recorded here.
//
// Enforcement happens at execution time, in the main process,
// immediately before a verb runs (see bridge.js). Nothing in this
// module is reachable from a task: policy mutation methods are only
// wired to local-UI IPC handlers in bridge-electron.js. There is no
// verb, here or anywhere in the bridge, that changes policy, grants
// permissions, or elevates privileges.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes, randomUUID } = require("node:crypto");

const POLICY_FILE = "bridge-policy.json";
const DEVICE_KEY_NAME = "orba-bridge-device-key";
const SCHEMA_VERSION = 1;
const MODES = ["allow_once", "allow_task", "allow_persistent", "deny"];
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PERSISTENT_TTL_MS = 30 * DAY_MS;
const MAX_PERSISTENT_TTL_MS = 90 * DAY_MS;
const MAX_TASK_GRANT_TTL_MS = DAY_MS;
const DEFAULT_STOP_HOTKEY = "CommandOrControl+Alt+S";

// Scope classes a rule can name. fs/term scopes embed the granted
// root id (fs:<rootId>:read); app/control scopes embed the app id.
const SCOPE_CLASS = /^([a-z][a-z0-9-]*)(?::([A-Za-z0-9._-]{1,80}))?(?::(read|write))?$/;

function fail(message) {
  throw new Error(message);
}

function validateScope(scopeClass, scopeValue) {
  if (typeof scopeClass !== "string" || scopeClass.length > 120 || !SCOPE_CLASS.test(scopeClass)) {
    fail("Invalid permission scope.");
  }
  if (scopeValue !== undefined && (typeof scopeValue !== "string" || scopeValue.length > 300)) {
    fail("Invalid permission scope value.");
  }
}

function freshState() {
  return {
    version: SCHEMA_VERSION,
    bridgeEnabled: false,
    controlTierEnabled: false,
    onboarding: null, // { completedAt, controlTier } once the local flow ran
    stopHotkey: DEFAULT_STOP_HOTKEY,
    deviceId: null,
    deviceKeyFingerprint: null,
    roots: [], // { id, path (canonical absolute), label, createdAt }
    rules: [], // { id, scopeClass, scopeValue, mode, taskId?, createdAt, expiresAt?, consumedAt?, revokedAt? }
  };
}

function createPolicyStore(options) {
  const dir = options?.dir;
  if (typeof dir !== "string" || !dir) fail("Policy store requires a directory.");
  const secretStore = options.secretStore;
  if (
    !secretStore ||
    typeof secretStore.read !== "function" ||
    typeof secretStore.write !== "function"
  ) {
    fail("Policy store requires a secret store.");
  }
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const file = path.join(dir, POLICY_FILE);
  let state = freshState();

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return;
    } // first run: fresh state
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail("The local bridge policy file is unreadable.");
    }
    if (
      !parsed ||
      parsed.version !== SCHEMA_VERSION ||
      !Array.isArray(parsed.rules) ||
      !Array.isArray(parsed.roots)
    ) {
      fail("The local bridge policy file has an unsupported shape.");
    }
    state = { ...freshState(), ...parsed };
  }

  function save() {
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  load();

  // --- Device identity -------------------------------------------------
  // The pairing key is generated locally, stored only in the secret
  // store, and never crosses into the policy JSON or the journal.
  function ensureDeviceKey() {
    let key = secretStore.read(DEVICE_KEY_NAME);
    if (!key) {
      key = randomBytes(32);
      secretStore.write(DEVICE_KEY_NAME, key);
    }
    const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 16);
    if (!state.deviceId) state.deviceId = randomUUID();
    if (state.deviceKeyFingerprint !== fingerprint) {
      state.deviceKeyFingerprint = fingerprint;
      save();
    }
    return { deviceId: state.deviceId, fingerprint };
  }

  // --- Local-UI mutations (never task-reachable) ------------------------
  function setBridgeEnabled(enabled) {
    state.bridgeEnabled = enabled === true;
    save();
    return state.bridgeEnabled;
  }

  function completeOnboarding({ controlTier } = {}) {
    state.onboarding = { completedAt: now(), controlTier: controlTier === true };
    state.controlTierEnabled = controlTier === true;
    save();
    return { ...state.onboarding };
  }

  function setControlTierEnabled(enabled) {
    state.controlTierEnabled = enabled === true;
    save();
    return state.controlTierEnabled;
  }

  function addRoot(rawPath, label) {
    if (typeof rawPath !== "string" || !rawPath) fail("Invalid folder.");
    const canonical = fs.realpathSync(rawPath); // throws if it does not exist
    if (!fs.statSync(canonical).isDirectory()) fail("That path is not a folder.");
    const existing = state.roots.find((r) => r.path === canonical);
    if (existing) return { ...existing };
    const root = {
      id: `root_${randomBytes(6).toString("hex")}`,
      path: canonical,
      label: (typeof label === "string" && label ? label : path.basename(canonical)).slice(0, 80),
      createdAt: now(),
    };
    state.roots.push(root);
    save();
    return { ...root };
  }

  function removeRoot(rootId) {
    const before = state.roots.length;
    state.roots = state.roots.filter((r) => r.id !== rootId);
    state.rules = state.rules.filter((r) => !r.scopeClass.includes(`:${rootId}`));
    if (state.roots.length !== before) save();
  }

  function getRoot(rootId) {
    const root = state.roots.find((r) => r.id === rootId);
    return root ? { ...root } : null;
  }

  function listRoots() {
    return state.roots.map((r) => ({ ...r }));
  }

  function addRule(input) {
    if (!input || typeof input !== "object") fail("Invalid permission rule.");
    const { scopeClass, scopeValue, mode } = input;
    validateScope(scopeClass, scopeValue);
    if (!MODES.includes(mode)) fail("Invalid permission decision.");
    const createdAt = now();
    const rule = {
      id: `rule_${randomBytes(6).toString("hex")}`,
      scopeClass,
      scopeValue: typeof scopeValue === "string" ? scopeValue : "",
      mode,
      createdAt,
    };
    if (mode === "allow_task") {
      if (typeof input.taskId !== "string" || !input.taskId || input.taskId.length > 200)
        fail("A task grant requires a task.");
      rule.taskId = input.taskId;
      const ttl =
        typeof input.ttlMs === "number" && input.ttlMs > 0
          ? Math.min(input.ttlMs, MAX_TASK_GRANT_TTL_MS)
          : MAX_TASK_GRANT_TTL_MS;
      rule.expiresAt = createdAt + ttl;
    }
    if (mode === "allow_persistent") {
      // Mandatory expiry: a persistent rule without one is refused by
      // construction; the default is 30 days, renewable only locally.
      const ttl =
        typeof input.ttlMs === "number" && input.ttlMs > 0
          ? Math.min(input.ttlMs, MAX_PERSISTENT_TTL_MS)
          : DEFAULT_PERSISTENT_TTL_MS;
      rule.expiresAt = createdAt + ttl;
    }
    if (mode === "allow_once" && typeof input.ttlMs === "number" && input.ttlMs > 0) {
      rule.expiresAt = createdAt + Math.min(input.ttlMs, MAX_TASK_GRANT_TTL_MS);
    }
    state.rules.push(rule);
    save();
    return { ...rule };
  }

  function revokeRule(ruleId) {
    const rule = state.rules.find((r) => r.id === ruleId);
    if (!rule || rule.revokedAt) return false;
    rule.revokedAt = now();
    save();
    return true;
  }

  // Ends every task-scoped grant for a task (task end, stop, revoke).
  function endTaskGrants(taskId) {
    let changed = false;
    for (const rule of state.rules) {
      if (rule.mode === "allow_task" && rule.taskId === taskId && !rule.revokedAt) {
        rule.revokedAt = now();
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function listRules() {
    return state.rules.map((r) => ({ ...r }));
  }

  function summary() {
    const at = now();
    const live = state.rules.filter(
      (r) => !r.revokedAt && !r.consumedAt && (r.expiresAt === undefined || r.expiresAt > at),
    );
    return {
      bridgeEnabled: state.bridgeEnabled,
      controlTierEnabled: state.controlTierEnabled,
      onboarded: state.onboarding !== null,
      stopHotkey: state.stopHotkey,
      deviceId: state.deviceId,
      roots: state.roots.map((r) => ({ id: r.id, label: r.label })),
      liveRules: live.length,
      persistentRules: live.filter((r) => r.mode === "allow_persistent").length,
      taskGrants: live.filter((r) => r.mode === "allow_task").length,
    };
  }

  // --- Execution-time authorization -------------------------------------
  // Called by bridge.js immediately before a verb runs. Deny and
  // revoked rules win over every allow. allow_once is consumed here —
  // at the moment of use, not at grant time — so a grant checked but
  // never executed is never spent.
  function authorize({ scopeClass, scopeValue = "", taskId = null, needsControl = false }) {
    validateScope(scopeClass, scopeValue);
    if (!state.bridgeEnabled) return { allowed: false, reason: "bridge-disabled" };
    if (!state.onboarding) return { allowed: false, reason: "onboarding-required" };
    if (needsControl && !state.controlTierEnabled)
      return { allowed: false, reason: "control-tier-off" };
    const at = now();
    const matches = (r) =>
      r.scopeClass === scopeClass &&
      (r.scopeValue ?? "") === scopeValue &&
      (r.expiresAt === undefined || r.expiresAt > at);
    for (const rule of state.rules) {
      if (rule.mode === "deny" && !rule.revokedAt && matches(rule)) {
        return { allowed: false, reason: "denied", ruleId: rule.id };
      }
    }
    for (const rule of state.rules) {
      if (rule.revokedAt || rule.consumedAt || !matches(rule)) continue;
      if (rule.mode === "allow_task" && taskId && rule.taskId === taskId) {
        return { allowed: true, authRef: { mode: rule.mode, ruleId: rule.id } };
      }
    }
    for (const rule of state.rules) {
      if (rule.revokedAt || rule.consumedAt || !matches(rule)) continue;
      if (rule.mode === "allow_persistent")
        return { allowed: true, authRef: { mode: rule.mode, ruleId: rule.id } };
    }
    for (const rule of state.rules) {
      if (rule.revokedAt || rule.consumedAt || !matches(rule)) continue;
      if (rule.mode === "allow_once") {
        rule.consumedAt = at;
        save();
        return { allowed: true, authRef: { mode: rule.mode, ruleId: rule.id } };
      }
    }
    return { allowed: false, reason: "no-grant" };
  }

  return {
    ensureDeviceKey,
    setBridgeEnabled,
    completeOnboarding,
    setControlTierEnabled,
    addRoot,
    removeRoot,
    getRoot,
    listRoots,
    addRule,
    revokeRule,
    endTaskGrants,
    listRules,
    summary,
    authorize,
    get bridgeEnabled() {
      return state.bridgeEnabled;
    },
    get controlTierEnabled() {
      return state.controlTierEnabled;
    },
    get onboarded() {
      return state.onboarding !== null;
    },
    get stopHotkey() {
      return state.stopHotkey;
    },
    get deviceId() {
      return state.deviceId;
    },
  };
}

module.exports = { createPolicyStore, MODES, DEFAULT_STOP_HOTKEY };
