import { getChatRunStore } from "./chat-runs";
import { executePermissionPayload, type McpScope } from "./mcp-execution";
import { PERMISSION_WAIT_MS } from "./permissions";
import {
  claimPermissionDispatch,
  expireStalePermissionRequests,
  getPermissionRequest,
  listClaimedPermissionRequests,
  listDispatchablePermissionRequests,
  recordPermissionDispatchOutcome,
  type PermissionRequestRecord,
} from "./permissions-store";

/**
 * Approval-driven resumption (cycle 126, R4).
 *
 * Until this cycle an approval had exactly one effective moment:
 * the creating call's 90 s in-band wait. Cycle 115 made a later
 * decision a rejected no-op (fixing the A3-2 silent recording);
 * the cycle-126 audit showed the other side of that coin — a
 * decision could never be both recordable AND effective after
 * the creating run ended, so gated housekeeping that nobody
 * decided in the window was simply lost, and when the gated step
 * was load-bearing (Fable Sound's assembly) the build stranded.
 *
 * This dispatcher is the missing state. A request row now stores
 * the full operation (R2) and outlives its run (R3, 24 h TTL).
 * When the user approves a row whose creating call is no longer
 * waiting, the dispatcher claims it — one conditional UPDATE,
 * the same claim the in-band poll and the one-shot grant path
 * arbitrate through — executes the stored payload once through
 * the normal bridge path, and reports the outcome as a platform
 * note in the conversation (a journaled run record, folded back
 * in by the client like any background run) and on the card.
 *
 * Guarantees:
 * - Exactly once: the claim UPDATE is the single arbiter across
 *   the poll, duplicate approvals, repeated sweeps and processes.
 * - Denied and TTL-expired rows never reach the dispatcher.
 * - A dispatch whose outcome is unknowable (the process died
 *   mid-execution, the transport threw) is recorded "unknown"
 *   and NEVER auto-retried: for non-idempotent commands,
 *   at-most-once with a truthful unknown beats at-least-once
 *   with silent duplicates.
 *
 * Trigger points: on decision (permissions route), on web
 * startup (instrumentation), and on conversation open (the
 * permissions GET and the run-journal GET — the cycle-114
 * reconciliation shape).
 */

interface Identity {
  tenantId: string;
  userId: string;
}

export interface PermissionResumptionDeps {
  /** Executes one claimed record's stored payload. */
  execute: (record: PermissionRequestRecord) => Promise<{ ok: boolean; text: string }>;
  /** Posts a platform note into the record's conversation. */
  postNote: (record: PermissionRequestRecord, text: string) => void;
  /** True while the creating call could still be inside its
   *  in-band wait (its poll, not the dispatcher, owns the
   *  decision then). */
  isRunLive: (record: PermissionRequestRecord) => boolean;
  /** Core engine F1: when the approved request carries a route
   *  checkpoint, the router re-evaluates the route before the
   *  stored payload may execute. "skip" means the re-evaluated
   *  route no longer selects the approved method (changed,
   *  denied, or needing a fresh decision) — the payload must
   *  NOT execute blindly. Optional: deps built without it (and
   *  requests without a checkpoint) keep the pre-router flow
   *  exactly. */
  reevaluateRoute?: (
    record: PermissionRequestRecord,
  ) => Promise<{ action: "execute" | "skip"; text: string } | null>;
}

const WAIT_GRACE_MS = 5_000;

function defaultIsRunLive(record: PermissionRequestRecord): boolean {
  // The in-band wait lasts PERMISSION_WAIT_MS from creation; a
  // row younger than that (plus a small grace) may still have a
  // poll attached, whatever the run journal says — the MCP path
  // is not always backed by a journaled chat run.
  const young = Date.now() - record.createdAt < PERMISSION_WAIT_MS + WAIT_GRACE_MS;
  if (!record.runId) return young;
  try {
    const store = getChatRunStore();
    const run = store
      ?.listForConversation(record.conversationId, record.tenantId, record.userId)
      .find((entry) => entry.runId === record.runId);
    if (!run) return young;
    // A run still marked running but older than the wait window
    // has no poll anymore (its agent was told the command did not
    // run and moved on): the dispatcher owns the approval now.
    return run.status === "running" && young;
  } catch {
    return young;
  }
}

/**
 * The default note channel: a journaled, completed run record
 * whose text is the note. The client folds completed journal
 * entries back into the conversation as assistant messages (the
 * background-run recovery path), so the note appears in the
 * conversation without a live run. Best-effort: without a chat
 * run store the card's stored dispatch state still tells the
 * truth when the conversation is next opened.
 */
function defaultPostNote(record: PermissionRequestRecord, text: string): void {
  try {
    const store = getChatRunStore();
    if (!store) return;
    const runId = `perm_dispatch_${record.id}`;
    store.start({
      runId,
      traceId: runId,
      conversationId: record.conversationId,
      tenantId: record.tenantId,
      userId: record.userId,
    });
    store.appendText(runId, text);
    store.recordResult(runId, { agentLabel: "Orba" });
    store.finish(runId, "completed");
  } catch {
    // The note is reporting, not execution; the dispatch record
    // itself is already durable in the permission store.
  }
}

function defaultExecute(record: PermissionRequestRecord): Promise<{ ok: boolean; text: string }> {
  const scope: McpScope = { tenantId: record.tenantId, userId: record.userId };
  return executePermissionPayload({ scope, record });
}

/**
 * The default route re-evaluation (core engine F1): a cheap
 * checkpoint lookup first — requests without a route checkpoint
 * return null without loading the router at all — and only a
 * checkpointed request re-enters `routeOperation`.
 */
async function defaultReevaluateRoute(
  record: PermissionRequestRecord,
): Promise<{ action: "execute" | "skip"; text: string } | null> {
  const { getRouteCheckpointByCard } = await import("./capability-router-store");
  if (!getRouteCheckpointByCard(record.id)) return null;
  const { routeReevaluationForRecord } = await import("./capability-router");
  const result = await routeReevaluationForRecord(record);
  return result ? { action: result.action, text: result.text } : null;
}

export function defaultResumptionDeps(): PermissionResumptionDeps {
  return {
    execute: defaultExecute,
    postNote: defaultPostNote,
    isRunLive: defaultIsRunLive,
    reevaluateRoute: defaultReevaluateRoute,
  };
}

export function isDispatchable(
  record: PermissionRequestRecord,
  deps: PermissionResumptionDeps = defaultResumptionDeps(),
): boolean {
  if (record.status !== "allowed" || record.consumed || !record.payloadJson) return false;
  return !deps.isRunLive(record);
}

/**
 * Claims and executes one approved request, if it is
 * dispatchable. Returns the terminal dispatch status, or null
 * when there was nothing to do (not approved, already claimed,
 * payload-less, or the creating call is still waiting in-band).
 */
export async function dispatchPermissionRequest(
  identity: Identity,
  requestId: string,
  deps: PermissionResumptionDeps = defaultResumptionDeps(),
): Promise<"executed" | "failed" | "unknown" | null> {
  const record = getPermissionRequest(identity, requestId);
  if (!record || !isDispatchable(record, deps)) return null;
  const claimed = claimPermissionDispatch(requestId);
  if (!claimed) return null; // Another path claimed it first.
  console.info(
    `[PERMISSIONS] dispatching approved request=${claimed.id} tool=${claimed.tool} conversation=${claimed.conversationId}`,
  );
  let outcome: { ok: boolean; text: string };
  try {
    // Core engine F1: a checkpointed approval re-enters the
    // router before anything executes. If the re-evaluated
    // route no longer selects the approved method, the stored
    // payload does not run — the dispatch is recorded as failed
    // with the re-evaluation's own account of why, and the user
    // is told in the conversation.
    if (deps.reevaluateRoute) {
      const route = await deps.reevaluateRoute(claimed);
      if (route?.action === "skip") {
        recordPermissionDispatchOutcome(claimed.id, "failed", route.text);
        deps.postNote(claimed, route.text);
        console.info(
          `[PERMISSIONS] dispatch request=${claimed.id} skipped after route re-evaluation`,
        );
        return "failed";
      }
    }
    outcome = await deps.execute(claimed);
  } catch (error) {
    // The execution's outcome is unknowable (transport/process
    // failure mid-dispatch): record it honestly and never retry.
    const text =
      "The operation you approved may not have completed — its outcome is unknown, so it will not be retried automatically. Check the workspace before running it again.";
    recordPermissionDispatchOutcome(claimed.id, "unknown", text);
    deps.postNote(claimed, text);
    console.warn(
      `[PERMISSIONS] dispatch outcome unknown request=${claimed.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "unknown";
  }
  const status = outcome.ok ? "executed" : "failed";
  recordPermissionDispatchOutcome(claimed.id, status, outcome.text);
  deps.postNote(claimed, outcome.text);
  console.info(`[PERMISSIONS] dispatch request=${claimed.id} outcome=${status}`);
  return status;
}

/**
 * Dispatches every dispatchable approval for an identity,
 * optionally scoped to one conversation. Returns how many
 * requests were dispatched. Safe to call repeatedly and
 * concurrently: the claim decides who executes.
 */
export async function sweepApprovedPermissions(
  identity: Identity,
  filter: { conversationId?: string } = {},
  deps: PermissionResumptionDeps = defaultResumptionDeps(),
): Promise<number> {
  const candidates = listDispatchablePermissionRequests({ identity, ...filter });
  let dispatched = 0;
  for (const candidate of candidates) {
    const outcome = await dispatchPermissionRequest(identity, candidate.id, deps);
    if (outcome) dispatched += 1;
  }
  return dispatched;
}

/**
 * The conversation-open sweep: TTL-expire stale pending rows
 * (reporting each expiry the sweep itself caused — an undecided
 * operation the user never sees again should still be accounted
 * for in the conversation), then dispatch any approvals waiting
 * on this conversation.
 */
export async function sweepConversationPermissions(
  identity: Identity,
  conversationId: string,
  deps: PermissionResumptionDeps = defaultResumptionDeps(),
): Promise<void> {
  const expired = expireStalePermissionRequests(identity, { conversationId });
  for (const record of expired) {
    deps.postNote(
      record,
      "A permission request expired undecided, so the operation did not run.",
    );
  }
  await sweepApprovedPermissions(identity, { conversationId }, deps);
}

/**
 * Startup reconciliation: rows a previous process claimed but
 * never reported become "unknown" (never re-dispatched), each
 * with its note; then any approvals that were decided while the
 * web tier was down are dispatched.
 */
export async function sweepApprovedPermissionsOnStartup(
  deps: PermissionResumptionDeps = defaultResumptionDeps(),
): Promise<void> {
  for (const record of listClaimedPermissionRequests()) {
    const text =
      "The operation you approved may not have completed — its outcome is unknown, so it will not be retried automatically. Check the workspace before running it again.";
    recordPermissionDispatchOutcome(record.id, "unknown", text);
    deps.postNote(record, text);
    console.warn(`[PERMISSIONS] reconciled orphaned dispatch request=${record.id} as unknown`);
  }
  const identities = new Map<string, Identity>();
  for (const record of listDispatchablePermissionRequests()) {
    const key = `${record.tenantId}\n${record.userId}`;
    if (!identities.has(key)) identities.set(key, { tenantId: record.tenantId, userId: record.userId });
  }
  for (const identity of identities.values()) {
    await sweepApprovedPermissions(identity, {}, deps);
  }
}

/**
 * When a denial lands after the creating run has ended, the agent
 * is no longer there to report it — the platform does, once, in
 * the conversation. A denial decided while the call still waits
 * (or while its run is alive) is reported by the agent itself,
 * so this only fires for the run-ended case.
 */
export function notePermissionDeniedIfRunEnded(
  identity: Identity,
  requestId: string,
  deps: PermissionResumptionDeps = defaultResumptionDeps(),
): void {
  const record = getPermissionRequest(identity, requestId);
  if (!record || record.status !== "denied") return;
  if (deps.isRunLive(record)) return;
  deps.postNote(record, "The operation you denied did not run.");
}
