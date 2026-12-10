import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatRunStore } from "./chat-runs";
import { authorizeBridgeTool } from "./permissions";
import {
  consumeOneShotGrant,
  createPermissionRequest,
  decidePermissionRequest,
  getPermissionRequest,
  getToolPolicy,
  listPermissionRequests,
  permissionSummaryHash,
} from "./permissions-store";

/**
 * Cycle 115: a permission card must never outlive its run.
 * Replays the battery attempt-3 build-2 incident shape: a run
 * asks, the wait times out, the run completes in the background —
 * and the card must be expired by the close, so the user's late
 * click is rejected instead of silently recorded against a dead
 * run (production log: decision for perm_b684cd82 was recorded
 * AFTER run_9fb0cd1b's closing engine line).
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const conversationId = "session_1796876932738";
const otherConversationId = "session_1796876932999";

let dir: string;
let previousDb: string | undefined;
let store: ChatRunStore;

function startRun(runId: string, conv: string): void {
  store.start({ runId, traceId: `trace-${runId}`, conversationId: conv, ...identity });
}

function makeRequest(id: string, conv: string, summary: string) {
  return createPermissionRequest({
    id,
    identity,
    conversationId: conv,
    tool: "project_run_command",
    summary,
  });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-perm-lifecycle-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  store = new ChatRunStore(join(dir, "chat-runs.sqlite"));
});

afterAll(() => {
  if (previousDb === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

describe("permission requests bound to the chat-run lifecycle", () => {
  it("expires the closing run's pending requests; decided and foreign requests are untouched", () => {
    startRun("run_close_a", conversationId);
    const pending = makeRequest("perm_close_pending", conversationId, "rm -rf build");
    const decided = makeRequest("perm_close_decided", conversationId, "rm -rf dist");
    decidePermissionRequest(identity, decided.id, "allow_once");
    const foreign = makeRequest("perm_close_foreign", otherConversationId, "rm -rf build");

    store.finish("run_close_a", "completed");

    const expired = getPermissionRequest(identity, pending.id);
    expect(expired?.status).toBe("expired");
    expect(expired?.decision).toBeNull();
    expect(expired?.decidedAt).not.toBeNull();
    // A decision granted while the run was alive stays granted.
    expect(getPermissionRequest(identity, decided.id)?.status).toBe("allowed");
    // Another conversation's pending request is not this run's to expire.
    expect(getPermissionRequest(identity, foreign.id)?.status).toBe("pending");
    // The reload payload (listPermissionRequests is what the card's
    // GET serializes) carries the expired state.
    const listed = listPermissionRequests(identity, { conversationId });
    expect(listed.find((r) => r.id === pending.id)?.status).toBe("expired");
  });

  it("rejects a decision submitted after expiry and records nothing", () => {
    const late = decidePermissionRequest(identity, "perm_close_pending", "allow_once");
    expect(late?.status).toBe("expired");
    expect(late?.decision).toBeNull();
    expect(
      consumeOneShotGrant(
        identity,
        "project_run_command",
        permissionSummaryHash("project_run_command", "rm -rf build"),
      ),
    ).toBe(false);
    // Not even an "always" decision may leak a standing policy
    // out of a dead request.
    const lateAlways = decidePermissionRequest(identity, "perm_close_pending", "always_allow");
    expect(lateAlways?.status).toBe("expired");
    expect(getToolPolicy(identity, "project_run_command")).toBeNull();
  });

  it("expires pending requests when a process death interrupts the run", () => {
    const file = join(dir, "chat-runs-restart.sqlite");
    const first = new ChatRunStore(file);
    first.start({
      runId: "run_orphaned",
      traceId: "trace-orphaned",
      conversationId: otherConversationId,
      ...identity,
    });
    const pending = makeRequest("perm_orphaned", otherConversationId, "rm -rf cache");
    expect(getPermissionRequest(identity, pending.id)?.status).toBe("pending");

    // A new process opens the journal: the running run is recorded
    // as interrupted, and its card expires in the same path.
    const second = new ChatRunStore(file);
    const runs = second.listForConversation(
      otherConversationId,
      identity.tenantId,
      identity.userId,
    );
    expect(runs.find((r) => r.runId === "run_orphaned")?.status).toBe("interrupted");
    expect(getPermissionRequest(identity, pending.id)?.status).toBe("expired");
  });

  it("resolves a waiting call as denied when its request expires mid-wait", async () => {
    startRun("run_mid_wait", conversationId);
    const waiting = authorizeBridgeTool({
      ...identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf midwait",
      waitMs: 15_000,
    });
    // The request lands in the store while the call waits.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const requests = listPermissionRequests(identity, { conversationId });
    expect(requests.find((r) => r.summary === "rm -rf midwait")?.status).toBe("pending");

    store.finish("run_mid_wait", "completed");

    const outcome = await waiting;
    expect(outcome.decision).toBe("deny");
    if (outcome.decision === "deny") expect(outcome.reason).toContain("expired");
  });

  it("keeps the in-run flow unchanged: a decision while the run waits still allows the call", async () => {
    startRun("run_live", conversationId);
    const waiting = authorizeBridgeTool({
      ...identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf livebuild",
      waitMs: 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const mine = listPermissionRequests(identity, { conversationId }).find(
      (r) => r.summary === "rm -rf livebuild",
    );
    expect(mine?.status).toBe("pending");
    decidePermissionRequest(identity, mine!.id, "allow_once");
    await expect(waiting).resolves.toEqual({ decision: "allow" });
    store.finish("run_live", "completed");
    // The consumed, allowed request is not rewritten by the close.
    expect(getPermissionRequest(identity, mine!.id)?.status).toBe("allowed");
  });
});
