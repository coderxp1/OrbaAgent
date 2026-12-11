import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatRunStore } from "./chat-runs";
import { authorizeBridgeTool } from "./permissions";
import {
  PERMISSION_REQUEST_TTL_MS,
  consumeOneShotGrant,
  createPermissionRequest,
  decidePermissionRequest,
  expirePendingPermissionRequests,
  getPermissionRequest,
  getToolPolicy,
  listPermissionRequests,
  permissionSummaryHash,
} from "./permissions-store";

/**
 * Cycle 126 contract: the permission lifecycle is decoupled from
 * the chat-run lifecycle. This file deliberately rewrites the
 * cycle-115 incident replay (battery attempt 3, build 2): where
 * cycle 115 made a late decision a rejected no-op by expiring
 * the card at run close, cycle 126 keeps the request decidable
 * for 24 h and makes a late approval EFFECTIVE (the resumption
 * dispatcher executes the stored payload — covered in
 * permission-resumption.test.ts). What cycle 115 actually
 * required is preserved: no decision is ever recorded without
 * effect or feedback, and expiry/denial never authorize.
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

/** Ages a stored request past (or inside) its TTL by rewriting
 *  its created_at directly — the store's own clock is real time. */
function backdateRequest(id: string, ageMs: number): void {
  const db = new DatabaseSync(join(dir, "state.db"));
  db.prepare("UPDATE permission_requests SET created_at = ? WHERE id = ?").run(Date.now() - ageMs, id);
  db.close();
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

describe("permission requests decoupled from the chat-run lifecycle (cycle 126)", () => {
  it("a request whose run closes REMAINS pending and decidable — the new contract", () => {
    startRun("run_close_a", conversationId);
    const pending = makeRequest("perm_close_pending", conversationId, "rm -rf build");
    const decided = makeRequest("perm_close_decided", conversationId, "rm -rf dist");
    decidePermissionRequest(identity, decided.id, "allow_once");
    const foreign = makeRequest("perm_close_foreign", otherConversationId, "rm -rf build");

    store.finish("run_close_a", "completed");

    // The close changed nothing about the request: still pending,
    // still actionable, with its 24 h horizon intact.
    const after = getPermissionRequest(identity, pending.id);
    expect(after?.status).toBe("pending");
    expect(after?.decision).toBeNull();
    expect(after?.expiresAt).toBe(after!.createdAt + PERMISSION_REQUEST_TTL_MS);
    // A decision granted while the run was alive stays granted.
    expect(getPermissionRequest(identity, decided.id)?.status).toBe("allowed");
    expect(getPermissionRequest(identity, foreign.id)?.status).toBe("pending");

    // And the late decision is recorded — with effect (the
    // resumption dispatcher acts on it; see
    // permission-resumption.test.ts), not silently as in A3-2.
    const late = decidePermissionRequest(identity, pending.id, "allow_once");
    expect(late?.status).toBe("allowed");
    expect(late?.decision).toBe("allow_once");
    const listed = listPermissionRequests(identity, { conversationId });
    expect(listed.find((r) => r.id === pending.id)?.status).toBe("allowed");
  });

  it("browser disconnect changes nothing server-side: the row outlives the vanished browser", () => {
    // There is deliberately no disconnect hook to call — runs are
    // detached and the permission row is durable state. The
    // disconnect test's shape (attempt 12, build 4) is: the
    // browser goes away, time passes, the user returns. The row
    // must simply still be there, decidable.
    const request = makeRequest("perm_disconnect", conversationId, "rm -rf profile-cache");
    expect(getPermissionRequest(identity, request.id)?.status).toBe("pending");
    const decided = decidePermissionRequest(identity, request.id, "deny_once");
    expect(decided?.status).toBe("denied");
    // A denial is terminal: nothing about it can be spent later.
    expect(
      consumeOneShotGrant(
        identity,
        "project_run_command",
        permissionSummaryHash("project_run_command", "rm -rf profile-cache"),
      ),
    ).toBe(false);
  });

  it("TTL expiry closes a pending request; a late decision records nothing", () => {
    const stale = makeRequest("perm_ttl_stale", conversationId, "rm -rf stale-build");
    backdateRequest(stale.id, PERMISSION_REQUEST_TTL_MS + 60_000);

    // The next read transitions it — never presented as actionable.
    const read = getPermissionRequest(identity, stale.id);
    expect(read?.status).toBe("expired");
    expect(read?.decision).toBeNull();
    expect(read?.decidedAt).not.toBeNull();

    const late = decidePermissionRequest(identity, stale.id, "allow_once");
    expect(late?.status).toBe("expired");
    expect(late?.decision).toBeNull();
    expect(
      consumeOneShotGrant(
        identity,
        "project_run_command",
        permissionSummaryHash("project_run_command", "rm -rf stale-build"),
      ),
    ).toBe(false);
    // Not even an "always" decision may leak a standing policy
    // out of an expired request.
    const lateAlways = decidePermissionRequest(identity, stale.id, "always_allow");
    expect(lateAlways?.status).toBe("expired");
    expect(getToolPolicy(identity, "project_run_command")).toBeNull();

    // A request still inside its TTL is untouched by the sweep.
    const fresh = makeRequest("perm_ttl_fresh", conversationId, "rm -rf fresh-build");
    backdateRequest(fresh.id, PERMISSION_REQUEST_TTL_MS - 60_000);
    expect(getPermissionRequest(identity, fresh.id)?.status).toBe("pending");
  });

  it("a pending request survives a process restart and stays actionable", () => {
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
    // as interrupted — and (the cycle-126 change) its permission
    // request is NOT expired with it. Re-instantiating the stores
    // against the same files is the restart; the row is durable
    // on disk and still decidable.
    const second = new ChatRunStore(file);
    const runs = second.listForConversation(
      otherConversationId,
      identity.tenantId,
      identity.userId,
    );
    expect(runs.find((r) => r.runId === "run_orphaned")?.status).toBe("interrupted");
    expect(getPermissionRequest(identity, pending.id)?.status).toBe("pending");
    const decided = decidePermissionRequest(identity, pending.id, "allow_once");
    expect(decided?.status).toBe("allowed");
  });

  it("resolves a waiting call as denied when its request is explicitly expired mid-wait", async () => {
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

    // Run close no longer expires anything (above); an explicit
    // conversation cleanup still does, and the poll must resolve
    // truthfully rather than hang.
    expirePendingPermissionRequests(identity, conversationId);

    const outcome = await waiting;
    expect(outcome.decision).toBe("deny");
    if (outcome.decision === "deny") expect(outcome.reason).toContain("expired");
    store.finish("run_mid_wait", "completed");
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
    expect(getPermissionRequest(identity, mine!.id)?.consumed).toBe(true);
  });
});
