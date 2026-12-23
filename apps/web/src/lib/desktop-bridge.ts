import { randomUUID } from "node:crypto";
import {
  DESKTOP_BRIDGE_METHOD_ID,
  DESKTOP_BRIDGE_TOOL,
  DesktopBridgeMethodSource,
} from "./capability-methods/desktop-bridge";
import { type RouteOutcome, routeOperation } from "./capability-router";
import { getChatRunStore } from "./chat-runs";
import {
  BRIDGE_TASK_TERMINAL,
  type BridgeDeviceRecord,
  type BridgeStepResult,
  type BridgeTaskRecord,
  type BridgeTaskStatus,
  type BridgeTaskStep,
  type ClientJournalEntryInput,
  DESKTOP_TASK_TTL_MS,
  appendBridgeJournal,
  findBridgeTask,
  findBridgeTaskByIdempotencyKey,
  findDesktopDevice,
  findStepResult,
  findStepResultByIdempotencyKey,
  hasBridgeJournalEntry,
  hashTaskToken,
  insertBridgeTask,
  listBridgeTasks,
  listStepResults,
  mintTaskToken,
  recordClientJournalEntries,
  recordStepResult,
  registerDesktopDevice,
  revokeDesktopDevice as revokeDeviceRecord,
  setBridgeTaskCurrentStep,
  transitionBridgeTask,
} from "./desktop-bridge-store";
import { permissionSummaryHash } from "./permissions-store";

export { DESKTOP_BRIDGE_TOOL };

/**
 * The server half of the Desktop computer-use bridge
 * (COMPUTER-USE-DESIGN.md §2; the client half is the Electron
 * app's bridge-channel.js / bridge.js). This module is the
 * lifecycle and channel logic behind `/api/desktop/bridge/*`;
 * the route files are thin authenticated adapters over it.
 *
 * Lifecycle: a task is created only through the capability
 * router (F1) with the rung-5 Desktop reporter — a router
 * denial for the desktop capability (standing deny, a decided
 * denial for the same operation, a live task deny grant) means
 * no task exists, and a task's recorded grant scope can only
 * narrow its steps' own scopes, never widen them (F2). The
 * task's grant dies with the task: at its 24 h horizon, when
 * its run ends, on stop, and on revocation — after which it
 * accepts no further results and issues no further steps.
 *
 * Channel: the client reports its in-flight tasks BEFORE the
 * stream opens (its duplicate-execution guard), then receives
 * task frames over the stream (SSE). Delivery computes the
 * first step without a recorded result and sends from there
 * (`stepOffset`), so a reconnect can never re-issue a completed
 * side effect. Results are recorded exactly once per step; a
 * duplicate submission is answered from the journal.
 *
 * There is no elevation concept anywhere in this family: no
 * field, verb or status names one. Execution-time authorization
 * on the device stays the device's local policy store (design
 * §4) — this server side authorizes the TASK, never a device
 * privilege the user did not grant locally.
 */

type Identity = { tenantId: string; userId: string };

const MAX_STEPS = 100;
const SUMMARY_BOUND = 600;

function bound(text: string, max = SUMMARY_BOUND): string {
  return text.length > max ? text.slice(0, max) : text;
}

// --- verb scope table (mirrors the client's scopeFor) ------------------------

/**
 * The scope class each bridge verb requires, derived server-side
 * from the step's own arguments where they determine it. This
 * mirrors the client dispatcher's `scopeFor` (bridge.js): the
 * server records what a task may touch; the device enforces it
 * at execution time against its local policy. Window-dependent
 * verbs (focus, input) resolve their app scope on the device
 * from the window handle, so the server records the family form
 * (`app:*` / `control:*`) — the honest server-side statement.
 * An unknown verb has no scope: task creation refuses it,
 * exactly as the client refuses it at dispatch.
 */
export function bridgeStepScope(step: BridgeTaskStep): string | null {
  const args = (step.args ?? {}) as Record<string, unknown>;
  const str = (value: unknown, max: number): string | null =>
    typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
  switch (step.verb) {
    case "bridge.display.list":
    case "bridge.window.list":
    case "bridge.window.focusInfo":
    case "bridge.app.list":
      return "observe";
    case "bridge.display.capture":
      return "observe:screen";
    case "bridge.ax.snapshot":
      return "observe:accessibility";
    case "bridge.app.launch": {
      const appId = str(args.appId, 120);
      return appId ? `app:${appId}` : null;
    }
    case "bridge.window.focus":
      return "app:*";
    case "bridge.input.click":
    case "bridge.input.doubleClick":
    case "bridge.input.type":
    case "bridge.input.key":
    case "bridge.input.scroll":
      return "control:*";
    case "bridge.fs.list":
    case "bridge.fs.read": {
      const rootId = str(args.rootId, 200);
      return rootId ? `fs:${rootId}:read` : null;
    }
    case "bridge.fs.write": {
      const rootId = str(args.rootId, 200);
      return rootId ? `fs:${rootId}:write` : null;
    }
    case "bridge.fs.pick":
      return "user-mediated";
    case "bridge.term.exec": {
      const rootId = str(args.rootId, 200);
      return rootId ? `term:${rootId}` : null;
    }
    default:
      return null;
  }
}

// --- channel hub ---------------------------------------------------------------

export type BridgeFrame =
  | {
      type: "task";
      task: {
        taskId: string;
        runId: string | null;
        conversationId: string;
        steps: BridgeTaskStep[];
        stepOffset: number;
        idempotencyKey: string | null;
      };
    }
  | { type: "stop"; taskId?: string }
  | { type: "revoke"; taskId: string }
  | { type: "ping" };

export interface BridgeSubscriber {
  send: (frame: BridgeFrame) => void;
  close: () => void;
}

function identityKey(identity: Identity): string {
  return `${identity.tenantId}${identity.userId}`;
}
function deviceKey(identity: Identity, deviceId: string): string {
  return `${identityKey(identity)}${deviceId}`;
}

/**
 * In-process channel state: open streams per identity and the
 * presence record the rung-5 reporter reads. Channel state is
 * per-process by design (a restart closes every stream; the
 * client's reconnect + in-flight report reconciles, exactly as
 * in the device family). Durable facts — tasks, results, the
 * journal — live in the store, not here.
 *
 * Stream attribution: the client's stream request rides the
 * account session and carries no device id (bridge-channel.js),
 * so a stream subscribes for the identity; the device a task is
 * delivered to is the one the report/creation named. With one
 * desktop per account — the shipping reality — attribution is
 * exact; presence for a specific device additionally requires
 * that it was the identity's most recent reporter.
 */
export class DesktopBridgeChannelHub {
  private readonly streams = new Map<string, Set<BridgeSubscriber>>();
  private readonly lastSeenByDevice = new Map<string, number>();
  private readonly lastReporterByIdentity = new Map<string, string>();

  subscribe(identity: Identity, subscriber: BridgeSubscriber): () => void {
    const key = identityKey(identity);
    const set = this.streams.get(key) ?? new Set<BridgeSubscriber>();
    set.add(subscriber);
    this.streams.set(key, set);
    return () => {
      set.delete(subscriber);
      if (set.size === 0) this.streams.delete(key);
    };
  }

  touchPresence(identity: Identity, deviceId: string, now: number = Date.now()): void {
    this.lastSeenByDevice.set(deviceKey(identity, deviceId), now);
    this.lastReporterByIdentity.set(identityKey(identity), deviceId);
  }

  presence(
    identity: Identity,
    deviceId: string,
  ): { streamOpen: boolean; lastSeenAt: number | null } {
    const open = (this.streams.get(identityKey(identity))?.size ?? 0) > 0;
    const singleDevice = this.lastReporterByIdentity.get(identityKey(identity)) === deviceId;
    return {
      streamOpen: open && singleDevice,
      lastSeenAt: this.lastSeenByDevice.get(deviceKey(identity, deviceId)) ?? null,
    };
  }

  /** Send a frame to every open stream of the identity. Returns
   *  how many subscribers received it. */
  publish(identity: Identity, frame: BridgeFrame): number {
    const set = this.streams.get(identityKey(identity));
    if (!set) return 0;
    let delivered = 0;
    for (const subscriber of [...set]) {
      try {
        subscriber.send(frame);
        delivered += 1;
      } catch {
        try {
          subscriber.close();
        } catch {
          /* already gone */
        }
        set.delete(subscriber);
      }
    }
    return delivered;
  }

  closeStreams(identity: Identity): void {
    const set = this.streams.get(identityKey(identity));
    if (!set) return;
    for (const subscriber of [...set]) {
      try {
        subscriber.close();
      } catch {
        /* already gone */
      }
    }
    this.streams.delete(identityKey(identity));
  }
}

const hubKey = Symbol.for("orba.desktopBridgeChannelHub");
export function getDesktopBridgeChannelHub(): DesktopBridgeChannelHub {
  const g = globalThis as unknown as Record<symbol, DesktopBridgeChannelHub | undefined>;
  if (!g[hubKey]) g[hubKey] = new DesktopBridgeChannelHub();
  return g[hubKey];
}

// --- journal shorthand -----------------------------------------------------------

interface JournalContext {
  task?: BridgeTaskRecord | null;
  deviceId?: string | null;
  conversationId?: string | null;
  runId?: string | null;
}

function journal(
  identity: Identity,
  ctx: JournalContext,
  entry: {
    actor: "user" | "agent" | "system" | "device";
    kind: string;
    stepIndex?: number | null;
    verb?: string | null;
    scopeClass?: string | null;
    outcome?: string | null;
    summary: string;
    detail?: string | null;
    idempotencyKey?: string | null;
  },
): void {
  appendBridgeJournal({
    tenantId: identity.tenantId,
    userId: identity.userId,
    taskId: ctx.task?.taskId ?? null,
    runId: ctx.task?.runId ?? ctx.runId ?? null,
    conversationId: ctx.task?.conversationId ?? ctx.conversationId ?? null,
    deviceId: ctx.deviceId ?? ctx.task?.deviceId ?? null,
    actor: entry.actor,
    kind: entry.kind,
    stepIndex: entry.stepIndex ?? null,
    verb: entry.verb ?? null,
    scopeClass: entry.scopeClass ?? null,
    outcome: entry.outcome ?? null,
    summary: bound(entry.summary),
    detail: entry.detail ?? null,
    idempotencyKey: entry.idempotencyKey ?? null,
    clientSeq: null,
  });
}

// --- task creation -----------------------------------------------------------------

export interface CreateBridgeTaskInput {
  identity: Identity;
  deviceId?: string;
  conversationId: string;
  runId?: string;
  profile: string;
  summary: string;
  steps: BridgeTaskStep[];
  /** Creation-level idempotency: a retry with the same key
   *  returns the existing task instead of creating a second. */
  idempotencyKey?: string;
  /** Optional scope ceiling: the task's steps must fit inside
   *  it. The recorded grant scope is the steps' own scopes —
   *  a ceiling can only narrow a task, never widen it. */
  grantScope?: string[];
}

export type CreateBridgeTaskResult =
  | { created: true; duplicate: boolean; task: BridgeTaskRecord; taskToken: string | null }
  | {
      created: false;
      outcome:
        | "denied"
        | "needs_authorization"
        | "unavailable"
        | "grant_scope_exceeded"
        | "invalid";
      reason: string;
      decisionId?: string;
      routeOutcome?: RouteOutcome;
      refusedScopes?: string[];
    };

/**
 * The operation identity for the router's denial filter: the
 * same summary hash a permission request for this tool and
 * summary would carry (permissions-store's
 * `permissionSummaryHash`), so a decided denial of the same
 * described operation — however it was first asked — ends a
 * bridge task creation as `denied` too (§1.4: a denial attaches
 * to the operation, not the method that asked).
 */
function operationSummaryHash(input: CreateBridgeTaskInput): string {
  return permissionSummaryHash(DESKTOP_BRIDGE_TOOL, input.summary);
}

export async function createDesktopBridgeTask(
  input: CreateBridgeTaskInput,
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): Promise<CreateBridgeTaskResult> {
  const now = deps.now ?? (() => Date.now());
  const hub = deps.hub ?? getDesktopBridgeChannelHub();
  const identity = input.identity;

  if (input.idempotencyKey) {
    const existing = findBridgeTaskByIdempotencyKey(identity, input.idempotencyKey);
    if (existing) {
      // A creation retry: the existing task is the answer. Its
      // token is NOT re-issued (it was shown once, at creation).
      return { created: true, duplicate: true, task: existing, taskToken: null };
    }
  }

  if (
    !Array.isArray(input.steps) ||
    input.steps.length === 0 ||
    input.steps.length > MAX_STEPS ||
    input.steps.some((step) => !step || typeof step.verb !== "string")
  ) {
    return {
      created: false,
      outcome: "invalid",
      reason: `a bridge task needs between 1 and ${MAX_STEPS} steps with named verbs`,
    };
  }

  const stepScopes: string[] = [];
  for (const step of input.steps) {
    const scope = bridgeStepScope(step);
    if (scope === null) {
      journal(
        identity,
        {
          deviceId: input.deviceId ?? null,
          conversationId: input.conversationId,
          runId: input.runId ?? null,
        },
        {
          actor: "system",
          kind: "task_create",
          verb: step.verb,
          outcome: "invalid",
          summary: `Bridge task creation refused: unknown or unscoped verb ${step.verb}.`,
          detail: "unknown-verb",
        },
      );
      return {
        created: false,
        outcome: "invalid",
        reason: `unknown bridge verb or unscoped arguments: ${step.verb}`,
      };
    }
    stepScopes.push(scope);
  }

  // Grant narrowing, at creation: the recorded grant scope is
  // exactly the steps' scopes; a caller-supplied ceiling that
  // does not cover a step refuses the whole task here — the
  // task is never created in a form wider than its grant.
  if (input.grantScope) {
    const ceiling = new Set(input.grantScope);
    const refusedScopes = [...new Set(stepScopes.filter((scope) => !ceiling.has(scope)))];
    if (refusedScopes.length) {
      journal(
        identity,
        {
          deviceId: input.deviceId ?? null,
          conversationId: input.conversationId,
          runId: input.runId ?? null,
        },
        {
          actor: "system",
          kind: "task_create",
          outcome: "grant_scope_exceeded",
          summary: `Bridge task creation refused: step scope(s) ${refusedScopes.join(", ")} exceed the granted scope.`,
          detail: "grant-scope-exceeded",
        },
      );
      return {
        created: false,
        outcome: "grant_scope_exceeded",
        reason: `step scope(s) outside the granted scope: ${refusedScopes.join(", ")}`,
        refusedScopes,
      };
    }
  }
  const grantScope = [...new Set(stepScopes)];

  const summaryHash = operationSummaryHash(input);
  const source = new DesktopBridgeMethodSource({
    deviceId: input.deviceId,
    presence: (id, deviceId) => hub.presence(id, deviceId),
  });
  const routeOutcome = await routeOperation(
    {
      identity,
      conversationId: input.conversationId,
      runId: input.runId,
      profile: input.profile,
      intent: {
        tool: DESKTOP_BRIDGE_TOOL,
        capability: DESKTOP_BRIDGE_TOOL,
        operationClass: "execute",
        summary: input.summary,
        summaryHash,
        costClass: "non-billable",
        location: "desktop",
      },
    },
    { sources: [source] },
  );

  if (routeOutcome.outcome === "denied") {
    journal(
      identity,
      {
        deviceId: input.deviceId ?? null,
        conversationId: input.conversationId,
        runId: input.runId ?? null,
      },
      {
        actor: "system",
        kind: "task_create",
        outcome: "denied",
        summary: `Bridge task creation denied by the capability router: ${routeOutcome.reason}`,
        detail: routeOutcome.filters.join(",") || "denied",
      },
    );
    return {
      created: false,
      outcome: "denied",
      reason: routeOutcome.reason,
      decisionId: routeOutcome.decisionId,
      routeOutcome,
    };
  }
  if (routeOutcome.outcome === "needs_authorization") {
    journal(
      identity,
      {
        deviceId: input.deviceId ?? null,
        conversationId: input.conversationId,
        runId: input.runId ?? null,
      },
      {
        actor: "system",
        kind: "task_create",
        outcome: "needs_authorization",
        summary:
          "Bridge task not created: the desktop method needs authorization first (no task exists).",
        detail: routeOutcome.candidate.statusReason ?? routeOutcome.candidate.status,
      },
    );
    return {
      created: false,
      outcome: "needs_authorization",
      reason: routeOutcome.candidate.statusReason ?? "the desktop method needs authorization first",
      decisionId: routeOutcome.decisionId,
      routeOutcome,
    };
  }
  if (
    routeOutcome.outcome !== "routed" ||
    routeOutcome.candidate.methodId !== DESKTOP_BRIDGE_METHOD_ID
  ) {
    const reason =
      routeOutcome.outcome === "unavailable"
        ? routeOutcome.reason
        : "the desktop method was not selected";
    journal(
      identity,
      {
        deviceId: input.deviceId ?? null,
        conversationId: input.conversationId,
        runId: input.runId ?? null,
      },
      {
        actor: "system",
        kind: "task_create",
        outcome: "unavailable",
        summary: `Bridge task not created: ${reason}`,
        detail: routeOutcome.outcome,
      },
    );
    return {
      created: false,
      outcome: "unavailable",
      reason,
      decisionId: routeOutcome.decisionId,
      routeOutcome,
    };
  }

  const deviceId = input.deviceId ?? routeOutcome.candidate.connectionId;
  if (!deviceId) {
    return {
      created: false,
      outcome: "unavailable",
      reason: "the route selected the desktop method but named no device",
      decisionId: routeOutcome.decisionId,
      routeOutcome,
    };
  }

  const taskToken = mintTaskToken();
  const createdAt = now();
  const task = insertBridgeTask({
    taskId: `dbtask_${randomUUID()}`,
    tenantId: identity.tenantId,
    userId: identity.userId,
    conversationId: input.conversationId,
    runId: input.runId ?? null,
    deviceId,
    profile: input.profile,
    summary: input.summary,
    steps: input.steps,
    stepScopes,
    grantScope,
    routeDecisionId: routeOutcome.decisionId,
    summaryHash,
    idempotencyKey: input.idempotencyKey ?? null,
    createdAt,
    expiresAt: createdAt + DESKTOP_TASK_TTL_MS,
    tokenHash: hashTaskToken(taskToken),
  });
  journal(
    identity,
    { task },
    {
      actor: "agent",
      kind: "task_created",
      outcome: "created",
      summary: `Bridge task created for the desktop: ${bound(input.summary, 200)} (${input.steps.length} step(s), grant scope ${grantScope.join(", ")}).`,
      detail: `route decision ${routeOutcome.decisionId}`,
    },
  );

  deliverBridgeTask(identity, task, { hub, now });
  // Re-read: delivery may have moved the task (delivered /
  // expired), and the caller deserves the true state.
  const fresh = findBridgeTask(identity, task.taskId) ?? task;
  return { created: true, duplicate: false, task: fresh, taskToken };
}

// --- delivery ------------------------------------------------------------------------

/**
 * Whether the task's grant is live enough to issue NEW steps:
 * not terminal, inside its horizon, and — for run-bound tasks —
 * its run still running (the F2 liveness rule, read from the
 * chat-run journal; fail-closed when the journal cannot prove
 * liveness). "run-ended" is distinguished from "unprovable" so
 * the caller can end the grant in the first case and merely
 * defer in the second.
 */
export function bridgeTaskGrantLiveness(
  task: BridgeTaskRecord,
  now: number = Date.now(),
): "live" | "expired" | "run-ended" | "unprovable" | "terminal" {
  if (BRIDGE_TASK_TERMINAL.has(task.status)) return "terminal";
  if (now > task.expiresAt) return "expired";
  if (!task.runId) return "live";
  try {
    const store = getChatRunStore();
    if (!store) return "unprovable";
    const runs = store.listForConversation(task.conversationId, task.tenantId, task.userId);
    const run = runs.find((candidate) => candidate.runId === task.runId);
    if (!run) return "unprovable";
    return run.status === "running" ? "live" : "run-ended";
  } catch {
    return "unprovable";
  }
}

/**
 * Deliver a task's remaining steps over the channel. The frame
 * starts at the first step without a recorded result
 * (`stepOffset`), so a redelivery after reconnect can never
 * re-issue a completed side effect — the server half of the
 * client's report-before-stream discipline. Returns how many
 * streams received the frame (0 = the task waits for the next
 * stream; nothing is marked delivered that was not).
 */
export function deliverBridgeTask(
  identity: Identity,
  task: BridgeTaskRecord,
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): number {
  const hub = deps.hub ?? getDesktopBridgeChannelHub();
  const now = deps.now ?? (() => Date.now());
  if (BRIDGE_TASK_TERMINAL.has(task.status)) return 0;

  const liveness = bridgeTaskGrantLiveness(task, now());
  if (liveness === "expired" || liveness === "run-ended") {
    transitionBridgeTask(task.taskId, "expired", now());
    journal(
      identity,
      { task },
      {
        actor: "system",
        kind: "task_expired",
        outcome: "expired",
        summary:
          liveness === "expired"
            ? "Bridge task expired: its 24 h grant horizon passed before delivery."
            : "Bridge task expired: its run ended, and the task grant died with it.",
        detail: liveness,
      },
    );
    return 0;
  }
  if (liveness === "unprovable") {
    journal(
      identity,
      { task },
      {
        actor: "system",
        kind: "task_delivery_deferred",
        outcome: "run-not-live",
        summary:
          "Bridge task delivery deferred: the run's liveness could not be proven from the run journal.",
        detail: "unprovable",
      },
    );
    return 0;
  }

  const results = listStepResults(task.taskId);
  const resultedSteps = new Set(results.map((result) => result.stepIndex));
  let offset = 0;
  while (offset < task.steps.length && resultedSteps.has(offset)) offset += 1;
  if (offset >= task.steps.length) {
    finalizeBridgeTask(identity, task, now());
    return 0;
  }

  const frame: BridgeFrame = {
    type: "task",
    task: {
      taskId: task.taskId,
      runId: task.runId,
      conversationId: task.conversationId,
      steps: task.steps.slice(offset),
      stepOffset: offset,
      idempotencyKey: task.idempotencyKey,
    },
  };
  const delivered = hub.publish(identity, frame);
  if (delivered > 0) {
    if (task.status === "created") transitionBridgeTask(task.taskId, "delivered", now());
    journal(
      identity,
      { task },
      {
        actor: "system",
        kind: "task_delivered",
        stepIndex: offset,
        outcome: "delivered",
        summary: `Bridge task delivered to the desktop (step ${offset} of ${task.steps.length}).`,
        detail: `streams: ${delivered}`,
      },
    );
  }
  return delivered;
}

/** Deliver every deliverable task for a device whose stream
 *  just opened (after its in-flight report was reconciled). */
export function deliverPendingBridgeTasks(
  identity: Identity,
  deviceId: string,
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): number {
  const tasks = listBridgeTasks(identity, { deviceId });
  let delivered = 0;
  for (const task of tasks) {
    if (task.status === "created" || task.status === "delivered" || task.status === "parked") {
      delivered += deliverBridgeTask(identity, task, deps);
    }
  }
  return delivered;
}

function finalizeBridgeTask(identity: Identity, task: BridgeTaskRecord, now: number): void {
  const results = listStepResults(task.taskId);
  if (results.length < task.steps.length) return;
  const outcomes = results.map((result) => result.outcome);
  let status: BridgeTaskStatus = "completed";
  if (outcomes.includes("stopped")) status = "stopped";
  else if (outcomes.includes("refused")) status = "refused";
  else if (outcomes.some((outcome) => outcome === "failed" || outcome === "unavailable")) {
    status = "completed-with-failures";
  }
  const updated = transitionBridgeTask(task.taskId, status, now);
  if (updated) {
    journal(
      identity,
      { task: updated },
      {
        actor: "system",
        kind: "task_finished",
        outcome: status,
        summary: `Bridge task finished: ${status}.`,
      },
    );
  }
}

// --- device gate -----------------------------------------------------------------------

export type DeviceGate =
  | { ok: true; device: BridgeDeviceRecord; registered: boolean }
  | { ok: false; reason: "device-revoked" | "device-unknown" };

/**
 * The channel endpoints' device gate: the device must be
 * registered to the calling identity and not revoked. The
 * in-flight report is the registration point (it is the first
 * call the client makes on connect); every other endpoint
 * requires an existing registration.
 */
export function gateDesktopDevice(
  identity: Identity,
  deviceId: string,
  options: { register?: boolean; hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): DeviceGate {
  const now = options.now ?? (() => Date.now());
  const hub = options.hub ?? getDesktopBridgeChannelHub();
  let device = findDesktopDevice(identity, deviceId);
  let registered = false;
  if (!device && options.register) {
    device = registerDesktopDevice(identity, deviceId, now());
    registered = Boolean(device);
    if (device && registered) {
      journal(
        identity,
        { deviceId },
        {
          actor: "device",
          kind: "device_registered",
          outcome: "registered",
          summary: "Desktop bridge device registered for this account.",
        },
      );
    }
  }
  if (!device) return { ok: false, reason: "device-unknown" };
  if (device.revokedAt) return { ok: false, reason: "device-revoked" };
  hub.touchPresence(identity, deviceId, now());
  return { ok: true, device, registered };
}

// --- channel submissions -----------------------------------------------------------------

export interface InFlightReportItem {
  taskId: string;
  runId?: string | null;
  status: string;
  currentStep?: number;
}

/**
 * Reconcile the client's in-flight report (sent before the
 * stream opens). Known tasks adopt the reported state; unknown
 * task ids are journaled as claims and create nothing — the
 * server never invents a task from a report.
 */
export function submitInFlightReport(
  identity: Identity,
  deviceId: string,
  inFlight: InFlightReportItem[],
  deps: { now?: () => number } = {},
): { accepted: true; tasks: Array<{ taskId: string; status: BridgeTaskStatus }> } {
  const now = deps.now ?? (() => Date.now());
  const reconciled: Array<{ taskId: string; status: BridgeTaskStatus }> = [];
  for (const item of Array.isArray(inFlight) ? inFlight : []) {
    if (!item || typeof item.taskId !== "string") continue;
    const task = findBridgeTask(identity, item.taskId);
    if (!task) {
      journal(
        identity,
        { deviceId },
        {
          actor: "device",
          kind: "in_flight_report",
          outcome: "unknown-task",
          summary: `Desktop reported in-flight task ${item.taskId}, which this server does not know; recorded as a claim, nothing created.`,
          detail: item.taskId,
        },
      );
      continue;
    }
    if (task.deviceId !== deviceId) {
      journal(
        identity,
        { task },
        {
          actor: "device",
          kind: "in_flight_report",
          outcome: "wrong-device",
          summary:
            "Desktop reported a task that belongs to a different device; the report was not applied.",
        },
      );
      continue;
    }
    if (BRIDGE_TASK_TERMINAL.has(task.status)) {
      journal(
        identity,
        { task },
        {
          actor: "device",
          kind: "in_flight_report",
          outcome: "task-terminal",
          summary: `Desktop reported in-flight state for a task that is already ${task.status} server-side; the server state stands.`,
        },
      );
      reconciled.push({ taskId: task.taskId, status: task.status });
      continue;
    }
    const reported: BridgeTaskStatus =
      item.status === "parked" ? "parked" : item.status === "running" ? "running" : task.status;
    if (reported !== task.status) transitionBridgeTask(task.taskId, reported, now());
    if (typeof item.currentStep === "number" && Number.isInteger(item.currentStep)) {
      setBridgeTaskCurrentStep(task.taskId, item.currentStep, now());
    }
    journal(
      identity,
      { task },
      {
        actor: "device",
        kind: "in_flight_report",
        stepIndex: typeof item.currentStep === "number" ? item.currentStep : null,
        outcome: item.status,
        summary: `Desktop reported task in flight: ${item.status} at step ${item.currentStep ?? 0}.`,
      },
    );
    reconciled.push({ taskId: task.taskId, status: reported });
  }
  return { accepted: true, tasks: reconciled };
}

export type AckResult =
  | { accepted: true; duplicate: boolean }
  | { accepted: false; reason: string };

export function submitBridgeAck(
  identity: Identity,
  deviceId: string,
  input: { taskId: string; stepIndex: number; status: string },
  deps: { now?: () => number } = {},
): AckResult {
  const now = deps.now ?? (() => Date.now());
  const refuse = (
    task: BridgeTaskRecord | null,
    reason: string,
    claimedTaskId?: string,
  ): AckResult => {
    journal(
      identity,
      { task, deviceId },
      {
        actor: "device",
        kind: "step_ack_refused",
        stepIndex: Number.isInteger(input.stepIndex) ? input.stepIndex : null,
        outcome: reason,
        summary: `Step acknowledgement refused (${reason}) for task ${task?.taskId ?? claimedTaskId ?? "unknown"}.`,
        detail: reason,
      },
    );
    return { accepted: false, reason };
  };

  const task = findBridgeTask(identity, input.taskId);
  if (!task) return refuse(null, "unknown-task", input.taskId);
  if (task.deviceId !== deviceId) return refuse(task, "wrong-device");
  if (
    !Number.isInteger(input.stepIndex) ||
    input.stepIndex < 0 ||
    input.stepIndex >= task.steps.length
  ) {
    return refuse(task, "invalid-step");
  }
  if (task.status === "stopped") return refuse(task, "task-stopped");
  if (task.status === "revoked") return refuse(task, "task-revoked");
  if (BRIDGE_TASK_TERMINAL.has(task.status)) return refuse(task, "task-finished");

  const step = task.steps[input.stepIndex];
  if (
    findStepResult(task.taskId, input.stepIndex) ||
    hasBridgeJournalEntry(identity, task.taskId, "step_ack", input.stepIndex)
  ) {
    journal(
      identity,
      { task },
      {
        actor: "device",
        kind: "step_ack_duplicate",
        stepIndex: input.stepIndex,
        verb: step.verb,
        outcome: "duplicate",
        summary: `Duplicate acknowledgement for step ${input.stepIndex} of the bridge task; answered from the journal.`,
      },
    );
    return { accepted: true, duplicate: true };
  }

  if (task.status === "created" || task.status === "delivered" || task.status === "parked") {
    transitionBridgeTask(task.taskId, "running", now());
  }
  setBridgeTaskCurrentStep(task.taskId, input.stepIndex, now());
  journal(
    identity,
    { task },
    {
      actor: "device",
      kind: "step_ack",
      stepIndex: input.stepIndex,
      verb: step.verb,
      scopeClass: task.stepScopes[input.stepIndex] ?? null,
      outcome: typeof input.status === "string" ? input.status : "started",
      summary: `Desktop started step ${input.stepIndex} (${step.verb}).`,
    },
  );
  return { accepted: true, duplicate: false };
}

export type ResultSubmission =
  | { accepted: true; duplicate: boolean; result: BridgeStepResult }
  | { accepted: false; reason: string };

export function submitBridgeResult(
  identity: Identity,
  deviceId: string,
  input: {
    taskId: string;
    stepIndex: number;
    idempotencyKey?: string | null;
    outcome: string;
    summary: string;
    data?: unknown;
  },
  deps: { now?: () => number } = {},
): ResultSubmission {
  const now = deps.now ?? (() => Date.now());
  const refuse = (
    task: BridgeTaskRecord | null,
    reason: string,
    claimedTaskId?: string,
  ): ResultSubmission => {
    journal(
      identity,
      { task, deviceId },
      {
        actor: "device",
        kind: "step_result_refused",
        stepIndex: Number.isInteger(input.stepIndex) ? input.stepIndex : null,
        outcome: reason,
        summary: `Step result refused (${reason}) for task ${task?.taskId ?? claimedTaskId ?? "unknown"}; nothing was recorded as an outcome.`,
        detail: reason,
        idempotencyKey: input.idempotencyKey ?? null,
      },
    );
    return { accepted: false, reason };
  };

  if (
    typeof input.taskId !== "string" ||
    !Number.isInteger(input.stepIndex) ||
    typeof input.outcome !== "string" ||
    typeof input.summary !== "string"
  ) {
    return refuse(null, "malformed");
  }
  const task = findBridgeTask(identity, input.taskId);
  if (!task) return refuse(null, "unknown-task", input.taskId);
  if (task.deviceId !== deviceId) return refuse(task, "wrong-device");
  if (input.stepIndex < 0 || input.stepIndex >= task.steps.length) {
    return refuse(task, "invalid-step");
  }

  // A stopped or revoked task accepts no further results: the
  // stop already ended its grant, and recording an outcome now
  // would resurrect work the user (or the server) halted.
  if (task.status === "stopped") return refuse(task, "task-stopped");
  if (task.status === "revoked") return refuse(task, "task-revoked");

  const step = task.steps[input.stepIndex];
  const existing = findStepResult(task.taskId, input.stepIndex);
  if (existing) {
    journal(
      identity,
      { task },
      {
        actor: "device",
        kind: "step_result_duplicate",
        stepIndex: input.stepIndex,
        verb: step.verb,
        outcome: "duplicate",
        summary: `Duplicate result for step ${input.stepIndex} answered from the journal; the recorded outcome stands.`,
        idempotencyKey: input.idempotencyKey ?? existing.idempotencyKey,
      },
    );
    return { accepted: true, duplicate: true, result: existing };
  }
  if (input.idempotencyKey) {
    const byKey = findStepResultByIdempotencyKey(identity, input.idempotencyKey);
    if (byKey) {
      journal(
        identity,
        { task },
        {
          actor: "device",
          kind: "step_result_duplicate",
          stepIndex: input.stepIndex,
          verb: step.verb,
          outcome: "duplicate",
          summary:
            "Result carried an idempotency key already on record; answered from the journal.",
          idempotencyKey: input.idempotencyKey,
        },
      );
      return { accepted: true, duplicate: true, result: byKey };
    }
  }

  if (BRIDGE_TASK_TERMINAL.has(task.status)) return refuse(task, "task-finished");

  const late = now() > task.expiresAt;
  const delivered = task.status !== "created";
  if (!delivered) {
    if (late) {
      transitionBridgeTask(task.taskId, "expired", now());
      return refuse(task, "task-expired");
    }
    // A result for a step the server never issued is a protocol
    // error, not an outcome.
    return refuse(task, "task-not-delivered");
  }

  const { result } = recordStepResult(
    {
      taskId: task.taskId,
      stepIndex: input.stepIndex,
      tenantId: identity.tenantId,
      userId: identity.userId,
      idempotencyKey: input.idempotencyKey ?? step.idempotencyKey ?? null,
      outcome: input.outcome,
      summary: bound(input.summary, 2000),
      data: input.data ?? null,
      late,
    },
    now(),
  );
  journal(
    identity,
    { task },
    {
      actor: "device",
      kind: "step_result",
      stepIndex: input.stepIndex,
      verb: step.verb,
      scopeClass: task.stepScopes[input.stepIndex] ?? null,
      outcome: input.outcome,
      summary: bound(input.summary),
      detail: late ? "late-outcome" : null,
      idempotencyKey: result.idempotencyKey,
    },
  );
  const fresh = findBridgeTask(identity, task.taskId);
  if (fresh) finalizeBridgeTask(identity, fresh, now());
  return { accepted: true, duplicate: false, result };
}

export function submitBridgeJournalSync(
  identity: Identity,
  deviceId: string,
  entries: ClientJournalEntryInput[],
  deps: { now?: () => number } = {},
): { accepted: number; duplicates: number } {
  const now = deps.now ?? (() => Date.now());
  const capped = Array.isArray(entries) ? entries.slice(0, 500) : [];
  const outcome = recordClientJournalEntries(identity, deviceId, capped, now());
  journal(
    identity,
    { deviceId },
    {
      actor: "device",
      kind: "journal_sync",
      outcome: "synced",
      summary: `Desktop journal sync: ${outcome.accepted} new entr${outcome.accepted === 1 ? "y" : "ies"}, ${outcome.duplicates} already on record.`,
      detail: `accepted: ${outcome.accepted}, duplicates: ${outcome.duplicates}`,
    },
  );
  return outcome;
}

/**
 * The client's stop notification (its global stop is local-first;
 * this POST is how the server learns). The named task — or, with
 * no task id, every active task of the device — is stopped
 * server-side: its grant dies here exactly as it died on the
 * device, and no further results are accepted for it.
 */
export function submitBridgeStopNotification(
  identity: Identity,
  deviceId: string,
  input: { taskId?: string | null; source?: string; panic?: boolean },
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): { stopped: string[] } {
  const now = deps.now ?? (() => Date.now());
  const stopped: string[] = [];
  const stopOne = (task: BridgeTaskRecord): void => {
    if (BRIDGE_TASK_TERMINAL.has(task.status)) return;
    transitionBridgeTask(task.taskId, "stopped", now());
    stopped.push(task.taskId);
    journal(
      identity,
      { task },
      {
        actor: "device",
        kind: "task_stopped",
        outcome: input.panic ? "panic" : "stopped",
        summary: `Bridge task stopped by the desktop's global stop (source: ${input.source ?? "local"}${input.panic ? ", panic: bridge disabled on the device" : ""}).`,
        detail: input.panic ? "panic" : "client-stop",
      },
    );
  };
  if (input.taskId) {
    const task = findBridgeTask(identity, input.taskId);
    if (task && task.deviceId === deviceId) stopOne(task);
    else if (task) {
      journal(
        identity,
        { task },
        {
          actor: "device",
          kind: "task_stop_refused",
          outcome: "wrong-device",
          summary: "A desktop stop notification named a task of a different device; not applied.",
        },
      );
    }
  } else {
    for (const task of listBridgeTasks(identity, { deviceId })) stopOne(task);
  }
  if (input.panic) {
    journal(
      identity,
      { deviceId },
      {
        actor: "device",
        kind: "bridge_panic",
        outcome: "panic",
        summary:
          "The desktop reported a panic stop: its bridge is disabled locally until the user re-enables it.",
      },
    );
  }
  return { stopped };
}

// --- server-initiated stop / revocation ---------------------------------------------

/**
 * Stop a task from the server side: the task state changes
 * first (a stopped task accepts no further results), then the
 * stop frame is published to the device's stream. The device
 * also has its own local stop; this is the revocation path,
 * never the only one (design §6).
 */
export function stopDesktopBridgeTask(
  identity: Identity,
  taskId: string,
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number; actor?: "user" | "system" } = {},
): BridgeTaskRecord | null {
  const hub = deps.hub ?? getDesktopBridgeChannelHub();
  const now = deps.now ?? (() => Date.now());
  const task = findBridgeTask(identity, taskId);
  if (!task) return null;
  if (!BRIDGE_TASK_TERMINAL.has(task.status)) {
    transitionBridgeTask(taskId, "stopped", now());
    journal(
      identity,
      { task },
      {
        actor: deps.actor ?? "user",
        kind: "task_stopped",
        outcome: "stopped",
        summary: "Bridge task stopped from the server; the stop was propagated to the desktop.",
        detail: "server-stop",
      },
    );
    hub.publish(identity, { type: "stop", taskId });
  }
  return findBridgeTask(identity, taskId);
}

export function revokeDesktopBridgeTask(
  identity: Identity,
  taskId: string,
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): BridgeTaskRecord | null {
  const hub = deps.hub ?? getDesktopBridgeChannelHub();
  const now = deps.now ?? (() => Date.now());
  const task = findBridgeTask(identity, taskId);
  if (!task) return null;
  if (!BRIDGE_TASK_TERMINAL.has(task.status)) {
    transitionBridgeTask(taskId, "revoked", now());
    journal(
      identity,
      { task },
      {
        actor: "user",
        kind: "task_revoked",
        outcome: "revoked",
        summary:
          "Bridge task revoked from the server; its grant is dead and the revocation was propagated to the desktop.",
        detail: "server-revoke",
      },
    );
    hub.publish(identity, { type: "revoke", taskId });
  }
  return findBridgeTask(identity, taskId);
}

/**
 * Revoke a whole device: the registry row is revoked, every
 * active task of the device is revoked with it, and its streams
 * are closed. A later report from the device is refused at the
 * gate — revocation is immediate, not eventual.
 */
export function revokeDesktopBridgeDevice(
  identity: Identity,
  deviceId: string,
  deps: { hub?: DesktopBridgeChannelHub; now?: () => number } = {},
): BridgeDeviceRecord | null {
  const hub = deps.hub ?? getDesktopBridgeChannelHub();
  const now = deps.now ?? (() => Date.now());
  const device = revokeDeviceRecord(identity, deviceId, now());
  if (!device) return null;
  for (const task of listBridgeTasks(identity, { deviceId })) {
    if (BRIDGE_TASK_TERMINAL.has(task.status)) continue;
    transitionBridgeTask(task.taskId, "revoked", now());
    journal(
      identity,
      { task },
      {
        actor: "user",
        kind: "task_revoked",
        outcome: "revoked",
        summary: "Bridge task revoked because its device was revoked.",
        detail: "device-revoked",
      },
    );
  }
  journal(
    identity,
    { deviceId },
    {
      actor: "user",
      kind: "device_revoked",
      outcome: "revoked",
      summary: "Desktop bridge device revoked; its tasks are revoked and its channel is closed.",
    },
  );
  hub.publish(identity, { type: "stop" });
  hub.closeStreams(identity);
  return device;
}
