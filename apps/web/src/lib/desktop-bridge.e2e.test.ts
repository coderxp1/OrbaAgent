import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDesktopBridgeTask,
  deliverPendingBridgeTasks,
  gateDesktopDevice,
  getDesktopBridgeChannelHub,
  stopDesktopBridgeTask,
  submitBridgeAck,
  submitBridgeJournalSync,
  submitBridgeResult,
  submitBridgeStopNotification,
  submitInFlightReport,
} from "./desktop-bridge";
import { findBridgeTask, listBridgeJournal, listStepResults } from "./desktop-bridge-store";

/**
 * End-to-end against the REAL desktop bridge client (core
 * engine slice 5): the Electron app's own bridge-policy.js,
 * bridge-journal.js, bridge.js and bridge-channel.js — the
 * exact modules that ship in the Desktop app — driven over an
 * in-process transport adapter wired to this slice's server
 * service, following the client's own bridge.test.cjs harness
 * patterns (fake native layer, memory secret store). The route
 * handlers are thin adapters over the same service and are
 * covered separately; what is proven here is that the real
 * client and the real server implementation complete the
 * bridge protocol together: report-before-stream, task
 * delivery, per-step ack/result, stop propagation, and
 * exactly-once outcomes.
 *
 * The client modules live in `orba desktop app/app` (Desktop
 * workstream, feat/computer-use). The directory is resolved
 * from ORBA_DESKTOP_BRIDGE_CLIENT_DIR or the repo root (its
 * home after the coordinated landing); when it is absent the
 * suite is skipped, never faked.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..", "..");
const clientDir =
  process.env.ORBA_DESKTOP_BRIDGE_CLIENT_DIR ?? join(repoRoot, "orba desktop app", "app");
const clientAvailable = existsSync(join(clientDir, "bridge.js"));

const nodeRequire = createRequire(import.meta.url);

// The client modules are plain CommonJS with no type surface;
// they are loaded by path, exactly as the Electron main
// process loads them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyModule = any;

function loadClient(): {
  createPolicyStore: AnyModule;
  createJournal: AnyModule;
  createChannel: AnyModule;
  createBridge: AnyModule;
} {
  return {
    createPolicyStore: nodeRequire(join(clientDir, "bridge-policy.js")).createPolicyStore,
    createJournal: nodeRequire(join(clientDir, "bridge-journal.js")).createJournal,
    createChannel: nodeRequire(join(clientDir, "bridge-channel.js")).createChannel,
    createBridge: nodeRequire(join(clientDir, "bridge.js")).createBridge,
  };
}

function memorySecretStore() {
  const map = new Map<string, Buffer>();
  return {
    map,
    read: (name: string) => map.get(name) ?? null,
    write: (name: string, buffer: Buffer) => map.set(name, Buffer.from(buffer)),
    delete: (name: string) => map.delete(name),
  };
}

interface FakeNativeState {
  captureGate: Promise<void> | null;
  calls: string[];
}

function fakeNative(state: FakeNativeState) {
  const capabilities = [
    "displays",
    "capture",
    "windows",
    "focusInfo",
    "ax",
    "apps",
    "launch",
    "focus",
    "input",
    "fs",
    "pick",
    "term",
  ];
  return {
    kind: "fake",
    platform: "test",
    async probe() {
      return {
        available: Object.fromEntries(capabilities.map((c) => [c, true])),
        observeLimited: false,
      };
    },
    async listDisplays() {
      state.calls.push("listDisplays");
      return [{ id: "1", bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }];
    },
    async capture() {
      state.calls.push("capture");
      if (state.captureGate) await state.captureGate;
      return { handle: "obs_1", width: 800, height: 600, byteLength: 1234 };
    },
    async listWindows() {
      state.calls.push("listWindows");
      return [{ handle: "win1", appId: "fixture.app", title: "Fixture Window" }];
    },
    async focusInfo() {
      return {
        windowHandle: "win1",
        appId: "fixture.app",
        field: { role: "textbox", isCredential: false },
      };
    },
    async axSnapshot() {
      return [{ role: "button", text: "OK" }];
    },
    async listApps() {
      return [{ id: "fixture.app", name: "Fixture" }];
    },
    async launchApp() {},
    async focusWindow() {},
    async input() {},
    async releaseInput(held: string[]) {
      return { released: held };
    },
    async abortCapture() {
      return true;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error("waitFor timed out");
}

const tenantId = "tenant-e2e";
const conversationId = "session_e2e";

let dir: string;
let previousStateDb: string | undefined;
let previousRunsDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-bridge-e2e-"));
  previousStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  previousRunsDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "chat-runs.sqlite");
});

afterAll(() => {
  if (previousStateDb === undefined)
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousStateDb;
  if (previousRunsDb === undefined) Reflect.deleteProperty(process.env, "ORBA_CHAT_RUNS_DB_FILE");
  else process.env.ORBA_CHAT_RUNS_DB_FILE = previousRunsDb;
  rmSync(dir, { recursive: true, force: true });
});

interface ClientRig {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bridge: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  channel: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  journal: any;
  deviceId: string;
}

/**
 * Build the real client (policy + journal + bridge + channel)
 * with its transport wired to the server service of this slice,
 * through the same global channel hub the stream route uses.
 */
function makeClient(userId: string, nativeState: FakeNativeState): ClientRig {
  const client = loadClient();
  const identity = { tenantId, userId };
  const hub = getDesktopBridgeChannelHub();
  const home = mkdtempSync(join(dir, "client-"));
  const policy = client.createPolicyStore({
    dir: home,
    secretStore: memorySecretStore(),
    now: () => Date.now(),
  });
  policy.ensureDeviceKey();
  policy.setBridgeEnabled(true);
  policy.completeOnboarding({ controlTier: true });
  policy.addRule({ scopeClass: "observe", scopeValue: "", mode: "allow_persistent" });
  policy.addRule({ scopeClass: "observe:screen", scopeValue: "", mode: "allow_persistent" });
  const deviceId = policy.deviceId as string;

  const journal = client.createJournal({ dir: home, now: () => Date.now() });
  const bridge = client.createBridge({
    policy,
    journal,
    native: fakeNative(nativeState),
    now: () => Date.now(),
    killGraceMs: 50,
  });

  const transport = async (
    route: string,
    body: Record<string, unknown> | null,
    onFrame?: (frame: unknown) => void,
  ): Promise<unknown> => {
    const presentedDevice = String(body?.deviceId ?? "");
    if (route.endsWith("/report")) {
      const gate = gateDesktopDevice(identity, presentedDevice, { register: true, hub });
      if (!gate.ok) throw new Error(`report refused: ${gate.reason}`);
      submitInFlightReport(identity, presentedDevice, (body?.inFlight ?? []) as never[]);
      return {};
    }
    if (route.endsWith("/stream")) {
      hub.subscribe(identity, {
        send: (frame) => onFrame?.(frame),
        close: () => {},
      });
      // Deliver what the report just reconciled.
      deliverPendingBridgeTasks(identity, deviceId, { hub });
      return new Promise(() => {}); // the stream stays open, like the real one
    }
    if (route.endsWith("/ack")) {
      const outcome = submitBridgeAck(identity, presentedDevice, body as never);
      if (!outcome.accepted) throw new Error(`ack refused: ${outcome.reason}`);
      return {};
    }
    if (route.endsWith("/result")) {
      const outcome = submitBridgeResult(identity, presentedDevice, body as never);
      if (!outcome.accepted) throw new Error(`result refused: ${outcome.reason}`);
      return {};
    }
    if (route.endsWith("/journal")) {
      submitBridgeJournalSync(identity, presentedDevice, (body?.entries ?? []) as never[]);
      return {};
    }
    if (route.endsWith("/stop")) {
      submitBridgeStopNotification(identity, presentedDevice, body as never, { hub });
      return {};
    }
    throw new Error(`unexpected route ${route}`);
  };

  const channel = client.createChannel({
    transport,
    journal,
    deviceId,
    getInFlight: () => bridge.getInFlight(),
    onTask: (task: unknown) => bridge.runTask(task),
    onRemoteStop: () => bridge.stop("server"),
    onRevoke: () => bridge.stop("server"),
    schedule: () => 0,
    unschedule: () => {},
  });
  bridge.attachChannel(channel);
  return { bridge, channel, journal, deviceId };
}

describe.skipIf(!clientAvailable)("real desktop bridge client against the slice-5 server", () => {
  it("completes a full task lifecycle: report, stream delivery, execution, results, server completion", async () => {
    const userId = "e2e-lifecycle";
    const identity = { tenantId, userId };
    const rig = makeClient(userId, { captureGate: null, calls: [] });
    rig.channel.start();
    await waitFor(() => rig.channel.isOnline());

    const created = await createDesktopBridgeTask({
      identity,
      deviceId: rig.deviceId,
      conversationId,
      profile: "max",
      summary: "List the windows and displays",
      steps: [
        { verb: "bridge.window.list", args: {} },
        { verb: "bridge.display.list", args: {} },
      ],
    });
    expect(created.created).toBe(true);
    if (!created.created) throw new Error("unreachable");
    const taskId = created.task.taskId;

    await waitFor(() => findBridgeTask(identity, taskId)?.status === "completed");
    const results = listStepResults(taskId);
    expect(results.map((result) => result.outcome)).toEqual(["success", "success"]);
    expect(results[0].summary).toContain("window");

    // The client's own journal executed each verb exactly once.
    const verbEntries = (rig.journal.readAll() as Array<Record<string, unknown>>).filter(
      (entry) => entry.kind === "verb" && entry.taskId === taskId,
    );
    expect(verbEntries.map((entry) => entry.verb)).toEqual([
      "bridge.window.list",
      "bridge.display.list",
    ]);

    // A duplicate submission of a recorded result is answered
    // from the journal — the outcome is never recorded twice.
    const duplicate = submitBridgeResult(identity, rig.deviceId, {
      taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "1 window(s) open",
    });
    expect(duplicate.accepted && duplicate.duplicate).toBe(true);
    expect(listStepResults(taskId)).toHaveLength(2);
    rig.channel.stop();
  });

  it("propagates a server stop mid-step: no further steps run and the in-flight result is refused", async () => {
    const userId = "e2e-stop";
    const identity = { tenantId, userId };
    let releaseCapture: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    const nativeState: FakeNativeState = { captureGate: gate, calls: [] };
    const rig = makeClient(userId, nativeState);
    rig.channel.start();
    await waitFor(() => rig.channel.isOnline());

    const created = await createDesktopBridgeTask({
      identity,
      deviceId: rig.deviceId,
      conversationId,
      profile: "max",
      summary: "Capture the screen, then list windows",
      steps: [
        { verb: "bridge.display.capture", args: {} },
        { verb: "bridge.window.list", args: {} },
      ],
    });
    expect(created.created).toBe(true);
    if (!created.created) throw new Error("unreachable");
    const taskId = created.task.taskId;

    // The capture step is genuinely in flight on the client:
    // acked server-side and inside the (gated) native capture.
    await waitFor(() => nativeState.calls.includes("capture"));
    expect(
      listBridgeJournal(identity, { taskId, kind: "step_ack" }).some(
        (entry) => entry.stepIndex === 0,
      ),
    ).toBe(true);
    const stopped = stopDesktopBridgeTask(identity, taskId, {});
    expect(stopped?.status).toBe("stopped");
    releaseCapture();

    // The in-flight step's result, delivered after the stop, is
    // refused server-side and journaled — never recorded. (This
    // wait also orders the assertions below: the result is only
    // delivered after the client journaled the step's outcome.)
    await waitFor(() =>
      listBridgeJournal(identity, { taskId, kind: "step_result_refused" }).some(
        (entry) => entry.outcome === "task-stopped",
      ),
    );
    // The client stopped: step 1 never executed locally.
    const verbEntries = (rig.journal.readAll() as Array<Record<string, unknown>>).filter(
      (entry) => entry.kind === "verb" && entry.taskId === taskId,
    );
    expect(verbEntries.map((entry) => entry.verb)).toEqual(["bridge.display.capture"]);
    expect(nativeState.calls).toEqual(["capture"]);
    expect(listStepResults(taskId)).toHaveLength(0);
    expect(findBridgeTask(identity, taskId)?.status).toBe("stopped");
    rig.channel.stop();
  });
});
