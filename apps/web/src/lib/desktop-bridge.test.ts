import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLocationCompleteness, queryAuditEvents } from "./audit-read";
import { type ChatRunStore, getChatRunStore } from "./chat-runs";
import {
  type BridgeFrame,
  DesktopBridgeChannelHub,
  bridgeStepScope,
  createDesktopBridgeTask,
  deliverBridgeTask,
  gateDesktopDevice,
  revokeDesktopBridgeDevice,
  revokeDesktopBridgeTask,
  stopDesktopBridgeTask,
  submitBridgeAck,
  submitBridgeJournalSync,
  submitBridgeResult,
  submitBridgeStopNotification,
  submitInFlightReport,
} from "./desktop-bridge";
import {
  findBridgeTask,
  findDesktopDevice,
  listBridgeJournal,
  listBridgeTasks,
  listStepResults,
  registerDesktopDevice,
  verifyTaskToken,
} from "./desktop-bridge-store";
import {
  createPermissionRequest,
  createTaskGrant,
  decidePermissionRequest,
  setToolPolicy,
} from "./permissions-store";

/**
 * Core engine slice 5: the server half of /api/desktop/bridge/*.
 * The load-bearing rules under test:
 * - a task exists only when the capability router routes the
 *   desktop method: standing deny, a decided denial and a live
 *   task deny grant each mean NO task (denied means denied);
 * - the recorded grant scope can only narrow a task's steps;
 * - delivery starts at the first unresulted step, so a
 *   redelivery can never re-issue a completed side effect;
 * - results are recorded exactly once per step and duplicates
 *   are answered from the journal;
 * - a stopped/revoked task accepts no further results, and the
 *   stop propagates to the device's stream;
 * - desktop credentials are client-type separated from the
 *   device family (M3): a device token never verifies here;
 * - every step and outcome is journaled with location
 *   "desktop", and the F3 audit model projects it.
 */

const tenantId = "tenant-bridge";
const conversationId = "session_bridge_1";

let dir: string;
let stateDb: string;
let previousStateDb: string | undefined;
let previousRunsDb: string | undefined;
let runs: ChatRunStore;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-desktop-bridge-"));
  stateDb = join(dir, "state.db");
  previousStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  previousRunsDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = stateDb;
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "chat-runs.sqlite");
  const store = getChatRunStore();
  if (!store) throw new Error("chat run store unavailable in test setup");
  runs = store;
});

afterAll(() => {
  if (previousStateDb === undefined)
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousStateDb;
  if (previousRunsDb === undefined) Reflect.deleteProperty(process.env, "ORBA_CHAT_RUNS_DB_FILE");
  else process.env.ORBA_CHAT_RUNS_DB_FILE = previousRunsDb;
  rmSync(dir, { recursive: true, force: true });
});

function identity(userId: string) {
  return { tenantId, userId };
}

interface OnlineDevice {
  frames: BridgeFrame[];
  unsubscribe: () => void;
}

/** A registered device with an open stream on the given hub. */
function onlineDevice(
  hub: DesktopBridgeChannelHub,
  userId: string,
  deviceId: string,
): OnlineDevice {
  const id = identity(userId);
  registerDesktopDevice(id, deviceId);
  hub.touchPresence(id, deviceId);
  const frames: BridgeFrame[] = [];
  const unsubscribe = hub.subscribe(id, {
    send: (frame) => frames.push(frame),
    close: () => {},
  });
  return { frames, unsubscribe };
}

const twoObserveSteps = [
  { verb: "bridge.window.list", args: {} },
  { verb: "bridge.display.list", args: {} },
];

function createInput(userId: string, deviceId: string, extra: Record<string, unknown> = {}) {
  return {
    identity: identity(userId),
    deviceId,
    conversationId,
    profile: "max",
    summary: "Look at the fixture app",
    steps: twoObserveSteps,
    ...extra,
  };
}

describe("task creation through the router", () => {
  it("routes and creates a task when a desktop is connected; the token verifies and is never stored in plaintext", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "create-user";
    const deviceId = "dev-create";
    const online = onlineDevice(hub, userId, deviceId);

    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    expect(result.created).toBe(true);
    if (!result.created) throw new Error("unreachable");
    expect(result.duplicate).toBe(false);
    expect(result.task.status).toBe("delivered");
    expect(result.task.grantScope).toEqual(["observe"]);
    expect(result.task.stepScopes).toEqual(["observe", "observe"]);
    expect(result.taskToken).toMatch(/^dbt_/);

    // Delivered over the channel at creation.
    const taskFrames = online.frames.filter((frame) => frame.type === "task");
    expect(taskFrames).toHaveLength(1);
    if (taskFrames[0].type === "task") {
      expect(taskFrames[0].task.stepOffset).toBe(0);
      expect(taskFrames[0].task.steps).toHaveLength(2);
    }

    // The token verifies for its own task and client type only.
    expect(verifyTaskToken(result.task.taskId, result.taskToken!)).toBe(true);
    expect(verifyTaskToken(result.task.taskId, result.taskToken!, "extension")).toBe(false);
    expect(verifyTaskToken(result.task.taskId, "d1.device-family-token")).toBe(false);
    expect(verifyTaskToken("dbtask_other", result.taskToken!)).toBe(false);

    // Only the hash is at rest.
    const db = new DatabaseSync(stateDb);
    const row = db
      .prepare("SELECT token_hash FROM desktop_bridge_tasks WHERE task_id = ?")
      .get(result.task.taskId) as { token_hash: string };
    db.close();
    expect(row.token_hash).not.toBe(result.taskToken);
    expect(row.token_hash).not.toContain(result.taskToken!);

    const journal = listBridgeJournal(identity(userId), { taskId: result.task.taskId });
    const created = journal.find((entry) => entry.kind === "task_created");
    expect(created?.location).toBe("desktop");
    expect(created?.actor).toBe("agent");
    online.unsubscribe();
  });

  it("creates nothing when no desktop is registered: needs_authorization", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "no-device-user";
    const result = await createDesktopBridgeTask(createInput(userId, "dev-ghost"), { hub });
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("needs_authorization");
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
  });

  it("creates nothing when the desktop is registered but offline: unavailable", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "offline-user";
    const deviceId = "dev-offline";
    registerDesktopDevice(identity(userId), deviceId, Date.now() - 10 * 60_000);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("unavailable");
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
  });

  it("a standing deny on the desktop_bridge tool means no task", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "standing-deny-user";
    onlineDevice(hub, userId, "dev-deny");
    setToolPolicy(identity(userId), "desktop_bridge", "deny");
    const result = await createDesktopBridgeTask(createInput(userId, "dev-deny"), { hub });
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("denied");
    expect(result.routeOutcome?.outcome).toBe("denied");
    if (result.routeOutcome?.outcome === "denied") {
      expect(result.routeOutcome.filters).toContain("standing_deny");
    }
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
    const journal = listBridgeJournal(identity(userId), { kind: "task_create" });
    expect(journal.some((entry) => entry.outcome === "denied")).toBe(true);
  });

  it("a decided denial of the same operation means no task, even for a different run", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "decided-deny-user";
    onlineDevice(hub, userId, "dev-decided");
    const row = createPermissionRequest({
      id: "perm_bridge_denied",
      identity: identity(userId),
      conversationId,
      tool: "desktop_bridge",
      summary: "Look at the fixture app",
    });
    decidePermissionRequest(identity(userId), row.id, "deny_once");
    const result = await createDesktopBridgeTask(createInput(userId, "dev-decided"), { hub });
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("denied");
    if (result.routeOutcome?.outcome === "denied") {
      expect(result.routeOutcome.filters).toContain("denied_operation");
    }
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
  });

  it("a live task deny grant for the run means no task", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "task-deny-user";
    onlineDevice(hub, userId, "dev-task-deny");
    runs.start({
      runId: "run_bridge_deny",
      traceId: "trace-bridge-deny",
      conversationId,
      tenantId,
      userId,
    });
    createTaskGrant(identity(userId), {
      conversationId,
      runId: "run_bridge_deny",
      tool: "desktop_bridge",
      mode: "deny",
    });
    const result = await createDesktopBridgeTask(
      createInput(userId, "dev-task-deny", { runId: "run_bridge_deny" }),
      { hub },
    );
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("denied");
    if (result.routeOutcome?.outcome === "denied") {
      expect(result.routeOutcome.filters).toContain("task_deny_grant");
    }
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
    runs.finish("run_bridge_deny", "completed");
  });

  it("grant-scope narrowing is enforced at creation: a step outside the ceiling refuses the task", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "narrow-user";
    onlineDevice(hub, userId, "dev-narrow");
    const result = await createDesktopBridgeTask(
      createInput(userId, "dev-narrow", {
        steps: [
          { verb: "bridge.window.list", args: {} },
          { verb: "bridge.display.capture", args: {} },
        ],
        grantScope: ["observe"],
      }),
      { hub },
    );
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("grant_scope_exceeded");
    expect(result.refusedScopes).toEqual(["observe:screen"]);
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
  });

  it("an unknown verb refuses creation", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "verb-user";
    onlineDevice(hub, userId, "dev-verb");
    const result = await createDesktopBridgeTask(
      createInput(userId, "dev-verb", { steps: [{ verb: "bridge.shell.exec", args: {} }] }),
      { hub },
    );
    expect(result.created).toBe(false);
    if (result.created) throw new Error("unreachable");
    expect(result.outcome).toBe("invalid");
    expect(listBridgeTasks(identity(userId))).toHaveLength(0);
  });

  it("creation is idempotent per key: a retry returns the same task and no second token", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "idem-user";
    onlineDevice(hub, userId, "dev-idem");
    const first = await createDesktopBridgeTask(
      createInput(userId, "dev-idem", { idempotencyKey: "create-key-1" }),
      { hub },
    );
    const second = await createDesktopBridgeTask(
      createInput(userId, "dev-idem", { idempotencyKey: "create-key-1" }),
      { hub },
    );
    expect(first.created && second.created).toBe(true);
    if (!first.created || !second.created) throw new Error("unreachable");
    expect(second.task.taskId).toBe(first.task.taskId);
    expect(second.duplicate).toBe(true);
    expect(second.taskToken).toBeNull();
    expect(listBridgeTasks(identity(userId))).toHaveLength(1);
  });

  it("derives the client scope classes server-side", () => {
    expect(bridgeStepScope({ verb: "bridge.display.capture", args: {} })).toBe("observe:screen");
    expect(bridgeStepScope({ verb: "bridge.app.launch", args: { appId: "fixture.app" } })).toBe(
      "app:fixture.app",
    );
    expect(bridgeStepScope({ verb: "bridge.fs.write", args: { rootId: "root1" } })).toBe(
      "fs:root1:write",
    );
    expect(bridgeStepScope({ verb: "bridge.term.exec", args: { rootId: "root1" } })).toBe(
      "term:root1",
    );
    expect(bridgeStepScope({ verb: "bridge.input.type", args: {} })).toBe("control:*");
    expect(bridgeStepScope({ verb: "bridge.app.launch", args: {} })).toBeNull();
    expect(bridgeStepScope({ verb: "bridge.unknown", args: {} })).toBeNull();
  });
});

describe("channel lifecycle", () => {
  async function createdTask(userId: string, deviceId: string, hub: DesktopBridgeChannelHub) {
    onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    return result.task;
  }

  it("runs the full lifecycle: deliver, ack, results, completion — all journaled at location desktop", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "lifecycle-user";
    const deviceId = "dev-life";
    const task = await createdTask(userId, deviceId, hub);
    const id = identity(userId);

    expect(
      submitBridgeAck(id, deviceId, { taskId: task.taskId, stepIndex: 0, status: "started" }),
    ).toEqual({ accepted: true, duplicate: false });
    const first = submitBridgeResult(id, deviceId, {
      taskId: task.taskId,
      stepIndex: 0,
      idempotencyKey: "step-key-0",
      outcome: "success",
      summary: "2 window(s) open",
      data: { windows: [] },
    });
    expect(first.accepted).toBe(true);
    expect(
      submitBridgeAck(id, deviceId, { taskId: task.taskId, stepIndex: 1, status: "started" }),
    ).toEqual({ accepted: true, duplicate: false });
    const second = submitBridgeResult(id, deviceId, {
      taskId: task.taskId,
      stepIndex: 1,
      outcome: "success",
      summary: "1 display(s) available",
    });
    expect(second.accepted).toBe(true);

    const finished = findBridgeTask(id, task.taskId);
    expect(finished?.status).toBe("completed");
    expect(listStepResults(task.taskId)).toHaveLength(2);

    const journal = listBridgeJournal(id, { taskId: task.taskId });
    expect(journal.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining([
        "task_created",
        "task_delivered",
        "step_ack",
        "step_result",
        "task_finished",
      ]),
    );
    expect(journal.every((entry) => entry.location === "desktop")).toBe(true);
    const resultEntry = journal.find((entry) => entry.kind === "step_result");
    expect(resultEntry?.verb).toBe("bridge.window.list");
    expect(resultEntry?.scopeClass).toBe("observe");
  });

  it("answers a duplicate result from the journal and records nothing twice", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "dup-user";
    const deviceId = "dev-dup";
    const task = await createdTask(userId, deviceId, hub);
    const id = identity(userId);
    const payload = {
      taskId: task.taskId,
      stepIndex: 0,
      idempotencyKey: "dup-key",
      outcome: "success",
      summary: "done",
    };
    const first = submitBridgeResult(id, deviceId, payload);
    const second = submitBridgeResult(id, deviceId, payload);
    expect(first.accepted && !first.duplicate).toBe(true);
    expect(second.accepted && second.duplicate).toBe(true);
    if (second.accepted) expect(second.result.summary).toBe("done");
    expect(listStepResults(task.taskId)).toHaveLength(1);

    // The same idempotency key on a different step is also a duplicate.
    const third = submitBridgeResult(id, deviceId, { ...payload, stepIndex: 1 });
    expect(third.accepted && third.duplicate).toBe(true);
    expect(listStepResults(task.taskId)).toHaveLength(1);

    const journal = listBridgeJournal(id, { taskId: task.taskId, kind: "step_result_duplicate" });
    expect(journal.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses and journals a result for an unknown task", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "unknown-user";
    const deviceId = "dev-unknown";
    registerDesktopDevice(identity(userId), deviceId);
    const outcome = submitBridgeResult(identity(userId), deviceId, {
      taskId: "dbtask_does_not_exist",
      stepIndex: 0,
      outcome: "success",
      summary: "forged",
    });
    expect(outcome).toEqual({ accepted: false, reason: "unknown-task" });
    const journal = listBridgeJournal(identity(userId), { kind: "step_result_refused" });
    expect(journal.some((entry) => entry.outcome === "unknown-task")).toBe(true);
    expect(listStepResults("dbtask_does_not_exist")).toHaveLength(0);
  });

  it("refuses a result for a step that was never delivered", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "undelivered-user";
    const deviceId = "dev-undelivered";
    const id = identity(userId);
    registerDesktopDevice(id, deviceId);
    hub.touchPresence(id, deviceId); // present, but no stream is open
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    expect(result.task.status).toBe("created");
    const outcome = submitBridgeResult(id, deviceId, {
      taskId: result.task.taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "premature",
    });
    expect(outcome).toEqual({ accepted: false, reason: "task-not-delivered" });
  });

  it("redelivery after reconnect starts at the first unresulted step", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "reconnect-user";
    const deviceId = "dev-reconnect";
    const id = identity(userId);
    const online = onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    submitBridgeResult(id, deviceId, {
      taskId: result.task.taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "first done",
    });
    online.frames.length = 0;
    const delivered = deliverBridgeTask(id, result.task, { hub });
    expect(delivered).toBe(1);
    const frame = online.frames.find((candidate) => candidate.type === "task");
    if (!frame || frame.type !== "task") throw new Error("no task frame");
    expect(frame.task.stepOffset).toBe(1);
    expect(frame.task.steps).toHaveLength(1);
    expect(frame.task.steps[0].verb).toBe("bridge.display.list");
  });

  it("reconciles the in-flight report: parked state adopted, unknown ids journaled as claims", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "report-user";
    const deviceId = "dev-report";
    const id = identity(userId);
    const task = await createdTask(userId, deviceId, hub);
    const outcome = submitInFlightReport(id, deviceId, [
      { taskId: task.taskId, runId: null, status: "parked", currentStep: 1 },
      { taskId: "dbtask_stranger", status: "running", currentStep: 0 },
    ]);
    expect(outcome.accepted).toBe(true);
    expect(outcome.tasks).toEqual([{ taskId: task.taskId, status: "parked" }]);
    expect(findBridgeTask(id, task.taskId)?.status).toBe("parked");
    expect(findBridgeTask(id, task.taskId)?.currentStep).toBe(1);
    const claims = listBridgeJournal(id, { kind: "in_flight_report" });
    expect(claims.some((entry) => entry.outcome === "unknown-task")).toBe(true);
    expect(listBridgeTasks(id)).toHaveLength(1);
  });

  it("journal sync is stored once per client sequence number", async () => {
    const userId = "sync-user";
    const deviceId = "dev-sync";
    const id = identity(userId);
    registerDesktopDevice(id, deviceId);
    const entries = [
      {
        seq: 1,
        kind: "verb",
        verb: "bridge.window.list",
        outcome: "success",
        summary: "2 window(s) open",
      },
      { seq: 2, kind: "task", outcome: "begun", summary: "Task begun with 2 step(s)." },
    ];
    expect(submitBridgeJournalSync(id, deviceId, entries)).toEqual({ accepted: 2, duplicates: 0 });
    expect(submitBridgeJournalSync(id, deviceId, entries)).toEqual({ accepted: 0, duplicates: 2 });
    const synced = listBridgeJournal(id, { kind: "client_journal" });
    expect(synced).toHaveLength(2);
    expect(synced.every((entry) => entry.location === "desktop")).toBe(true);
    expect(synced[0].verb).toBe("bridge.window.list");
  });

  it("accepts a late outcome for a delivered step after the grant horizon, marked late", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "late-user";
    const deviceId = "dev-late";
    const id = identity(userId);
    onlineDevice(hub, userId, deviceId);
    const t0 = Date.now();
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), {
      hub,
      now: () => t0,
    });
    if (!result.created) throw new Error("task was not created");
    const late = submitBridgeResult(
      id,
      deviceId,
      { taskId: result.task.taskId, stepIndex: 0, outcome: "success", summary: "slow step" },
      { now: () => t0 + 25 * 60 * 60_000 },
    );
    expect(late.accepted).toBe(true);
    if (late.accepted) expect(late.result.late).toBe(true);
    const journal = listBridgeJournal(id, { taskId: result.task.taskId, kind: "step_result" });
    expect(journal[0]?.detail).toBe("late-outcome");
  });
});

describe("stop and revocation", () => {
  it("propagates a server stop to the stream and refuses every later result", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "stop-user";
    const deviceId = "dev-stop";
    const id = identity(userId);
    const online = onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    const taskId = result.task.taskId;
    submitBridgeAck(id, deviceId, { taskId, stepIndex: 0, status: "started" });

    const stopped = stopDesktopBridgeTask(id, taskId, { hub });
    expect(stopped?.status).toBe("stopped");
    expect(online.frames.some((frame) => frame.type === "stop")).toBe(true);

    const late = submitBridgeResult(id, deviceId, {
      taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "finished anyway",
    });
    expect(late).toEqual({ accepted: false, reason: "task-stopped" });
    expect(listStepResults(taskId)).toHaveLength(0);
    // No further steps are issued for a stopped task.
    expect(deliverBridgeTask(id, stopped!, { hub })).toBe(0);
    const journal = listBridgeJournal(id, { taskId, kind: "step_result_refused" });
    expect(journal.some((entry) => entry.outcome === "task-stopped")).toBe(true);
  });

  it("a client stop notification stops the task server-side too", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "client-stop-user";
    const deviceId = "dev-client-stop";
    const id = identity(userId);
    onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    const outcome = submitBridgeStopNotification(id, deviceId, {
      taskId: result.task.taskId,
      source: "hotkey",
      panic: false,
    });
    expect(outcome.stopped).toEqual([result.task.taskId]);
    expect(findBridgeTask(id, result.task.taskId)?.status).toBe("stopped");
    const late = submitBridgeResult(id, deviceId, {
      taskId: result.task.taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "too late",
    });
    expect(late).toEqual({ accepted: false, reason: "task-stopped" });
  });

  it("revoking a task kills its grant and propagates the revoke frame", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "revoke-user";
    const deviceId = "dev-revoke";
    const id = identity(userId);
    const online = onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    const revoked = revokeDesktopBridgeTask(id, result.task.taskId, { hub });
    expect(revoked?.status).toBe("revoked");
    expect(
      online.frames.some((frame) => frame.type === "revoke" && frame.taskId === result.task.taskId),
    ).toBe(true);
    const late = submitBridgeResult(id, deviceId, {
      taskId: result.task.taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "too late",
    });
    expect(late).toEqual({ accepted: false, reason: "task-revoked" });
  });

  it("revoking a device revokes its tasks and closes the gate", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "device-revoke-user";
    const deviceId = "dev-device-revoke";
    const id = identity(userId);
    onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    const device = revokeDesktopBridgeDevice(id, deviceId, { hub });
    expect(device?.revokedAt).not.toBeNull();
    expect(findBridgeTask(id, result.task.taskId)?.status).toBe("revoked");
    expect(findDesktopDevice(id, deviceId)?.revokedAt).not.toBeNull();
    const gate = gateDesktopDevice(id, deviceId, { hub });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toBe("device-revoked");
  });

  it("client-type separation is enforced in the credential record itself", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "client-type-user";
    onlineDevice(hub, userId, "dev-types");
    const result = await createDesktopBridgeTask(createInput(userId, "dev-types"), { hub });
    if (!result.created) throw new Error("task was not created");
    const token = result.taskToken!;
    // Simulate a cross-family confusion: the same credential row
    // re-labelled as a device-family record must not verify as a
    // desktop credential, and vice versa.
    const db = new DatabaseSync(stateDb);
    db.prepare("UPDATE desktop_bridge_tasks SET client_type = 'extension' WHERE task_id = ?").run(
      result.task.taskId,
    );
    db.close();
    expect(verifyTaskToken(result.task.taskId, token, "desktop")).toBe(false);
    expect(verifyTaskToken(result.task.taskId, token, "extension")).toBe(true);
  });
});

describe("run-bound grant lifetime", () => {
  it("defers delivery while the run's liveness is unprovable, then delivers when the run is live", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "defer-user";
    const deviceId = "dev-defer";
    const id = identity(userId);
    const online = onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(
      createInput(userId, deviceId, { runId: "run_bridge_defer" }),
      { hub },
    );
    if (!result.created) throw new Error("task was not created");
    // The run journal has no such run: delivery was deferred at
    // creation, and the task was NOT marked delivered.
    expect(result.task.status).toBe("created");
    expect(online.frames.filter((frame) => frame.type === "task")).toHaveLength(0);

    runs.start({
      runId: "run_bridge_defer",
      traceId: "trace-bridge-defer",
      conversationId,
      tenantId,
      userId,
    });
    const delivered = deliverBridgeTask(id, result.task, { hub });
    expect(delivered).toBe(1);
    expect(online.frames.filter((frame) => frame.type === "task")).toHaveLength(1);
    runs.finish("run_bridge_defer", "completed");
  });

  it("expires the task when its run has ended: the grant died with the run", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "run-end-user";
    const deviceId = "dev-run-end";
    const id = identity(userId);
    onlineDevice(hub, userId, deviceId);
    runs.start({
      runId: "run_bridge_end",
      traceId: "trace-bridge-end",
      conversationId,
      tenantId,
      userId,
    });
    const result = await createDesktopBridgeTask(
      createInput(userId, deviceId, { runId: "run_bridge_end" }),
      { hub },
    );
    if (!result.created) throw new Error("task was not created");
    expect(result.task.status).toBe("delivered");
    runs.finish("run_bridge_end", "completed");
    const delivered = deliverBridgeTask(id, result.task, { hub });
    expect(delivered).toBe(0);
    expect(findBridgeTask(id, result.task.taskId)?.status).toBe("expired");
    const journal = listBridgeJournal(id, { taskId: result.task.taskId, kind: "task_expired" });
    expect(journal).toHaveLength(1);
    expect(journal[0].detail).toBe("run-ended");
  });
});

describe("F3 audit projection", () => {
  it("projects bridge events with location desktop and reports the source available", async () => {
    const hub = new DesktopBridgeChannelHub();
    const userId = "audit-user";
    const deviceId = "dev-audit";
    const id = identity(userId);
    onlineDevice(hub, userId, deviceId);
    const result = await createDesktopBridgeTask(createInput(userId, deviceId), { hub });
    if (!result.created) throw new Error("task was not created");
    submitBridgeResult(id, deviceId, {
      taskId: result.task.taskId,
      stepIndex: 0,
      outcome: "success",
      summary: "2 window(s) open",
    });

    const page = queryAuditEvents({ identity: id, kinds: ["bridge_task_created"], limit: 50 });
    expect(page.events).toHaveLength(1);
    expect(page.events[0].location).toBe("desktop");
    expect(page.events[0].sourceSystem).toBe("desktop_bridge");
    expect(page.events[0].runId).toBeUndefined();

    const results = queryAuditEvents({ identity: id, kinds: ["bridge_step_result"], limit: 50 });
    expect(results.events).toHaveLength(1);
    expect(results.events[0].location).toBe("desktop");
    expect(results.events[0].actor).toBe("device");

    const completeness = auditLocationCompleteness(id);
    const bridge = completeness.find((entry) => entry.sourceSystem === "desktop_bridge");
    expect(bridge?.available).toBe(true);
    expect(bridge?.locationFieldRecorded).toBe(true);
    expect(bridge?.withLocation).toBe(bridge?.events);
    expect(bridge?.locations.desktop).toBe(bridge?.events);
  });
});
