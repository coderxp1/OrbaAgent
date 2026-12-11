import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatRunStore } from "./chat-runs";
import { authorizeBridgeTool } from "./permissions";
import {
  dispatchPermissionRequest,
  type PermissionResumptionDeps,
} from "./permission-resumption";
import {
  decidePermissionRequest,
  getPermissionRequest,
  listPermissionRequests,
  type PermissionRequestRecord,
} from "./permissions-store";

/**
 * Cycle 127: permission-request de-duplication on re-issue.
 * The live-proof defect (staging, e52dd37): a run raised a
 * permission request, the web container restarted, the resumed
 * run re-issued the IDENTICAL command, and authorizeBridgeTool
 * created a SECOND pending row for the same operation in the
 * same conversation. Execution stayed exactly-once, but the
 * duplicate card must not exist — approving it after the
 * original had been approved and dispatched would have run the
 * operation a second time. A re-issued call now JOINS the live
 * request (pending, or decided "allow once" but unspent), and a
 * call whose operation was already dispatched resolves as
 * already handled. Denied and expired rows are never joined.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const conversationId = "session_1797000000127";
let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-permissions-join-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rowsFor(summary: string): PermissionRequestRecord[] {
  return listPermissionRequests(identity, { conversationId }).filter((r) => r.summary === summary);
}

function fakeDispatcher() {
  const executions: PermissionRequestRecord[] = [];
  const deps: PermissionResumptionDeps = {
    execute: async (record) => {
      executions.push(record);
      return { ok: true, text: "The command you approved has run (exit 0)." };
    },
    postNote: () => {},
    isRunLive: () => false,
  };
  return { executions, deps };
}

describe("authorizeBridgeTool request joining (cycle 127)", () => {
  it("two calls for the identical operation while the first is pending produce ONE row, released by one decision through one execution path", async () => {
    const summary = "rm -rf joinbuild";
    const first = authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary,
      payload: { kind: "command", argv: ["rm", "-rf", "joinbuild"] },
      runId: "run_original", waitMs: 10_000,
    });
    await sleep(300);
    // The resumed run re-issues the identical command.
    const second = authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary,
      payload: { kind: "command", argv: ["rm", "-rf", "joinbuild"] },
      runId: "run_resumed", waitMs: 10_000,
    });
    await sleep(300);
    const rows = rowsFor(summary);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");

    decidePermissionRequest(identity, rows[0].id, "allow_once");
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    // Both waiters resolve off the single row: exactly one wins
    // the claim and may execute; the other is told the operation
    // is being handled. Never two "allow"s for one approval.
    const decisions = [firstOutcome.decision, secondOutcome.decision].sort();
    expect(decisions).toEqual(["allow", "pending"]);
    const stored = getPermissionRequest(identity, rows[0].id);
    expect(stored?.consumed).toBe(true);
    expect(rowsFor(summary)).toHaveLength(1);
  });

  it("a re-issue after the original was decided allow_once and dispatched does not execute a second time", async () => {
    const summary = "rm -rf dispatchbuild";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary,
      payload: { kind: "command", argv: ["rm", "-rf", "dispatchbuild"] },
      runId: "run_finished", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    if (first.decision !== "pending") throw new Error("expected a pending request");
    decidePermissionRequest(identity, first.requestId, "allow_once");

    // The approval lands after the run ended: the dispatcher
    // claims the row and executes the stored payload once.
    const dispatcher = fakeDispatcher();
    expect(await dispatchPermissionRequest(identity, first.requestId, dispatcher.deps)).toBe("executed");
    expect(dispatcher.executions).toHaveLength(1);

    // The agent re-issues the identical command (a resumed run
    // retrying its interrupted step). No new row, no second
    // execution: the call resolves as already handled, pointing
    // at the original request.
    const reissue = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary,
      payload: { kind: "command", argv: ["rm", "-rf", "dispatchbuild"] },
      runId: "run_resumed", waitMs: 100,
    });
    expect(reissue).toEqual({ decision: "pending", requestId: first.requestId });
    expect(rowsFor(summary)).toHaveLength(1);
    expect(await dispatchPermissionRequest(identity, first.requestId, dispatcher.deps)).toBeNull();
    expect(dispatcher.executions).toHaveLength(1);
  });

  it("a re-issue after denial creates a fresh row instead of joining the denied one", async () => {
    const summary = "rm -rf deniedbuild";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary, waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    if (first.decision !== "pending") throw new Error("expected a pending request");
    decidePermissionRequest(identity, first.requestId, "deny_once");

    const second = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary, waitMs: 100,
    });
    expect(second.decision).toBe("pending");
    if (second.decision !== "pending") throw new Error("expected a pending request");
    expect(second.requestId).not.toBe(first.requestId);
    const rows = rowsFor(summary);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === first.requestId)?.status).toBe("denied");
    expect(rows.find((r) => r.id === second.requestId)?.status).toBe("pending");
  });

  it("a different command in the same conversation still creates its own row", async () => {
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf alpha", waitMs: 100,
    });
    const second = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf beta", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    expect(second.decision).toBe("pending");
    if (first.decision !== "pending" || second.decision !== "pending")
      throw new Error("expected pending requests");
    expect(second.requestId).not.toBe(first.requestId);
    expect(rowsFor("rm -rf alpha")).toHaveLength(1);
    expect(rowsFor("rm -rf beta")).toHaveLength(1);
  });

  it("P2 shape end-to-end: pending survives run end and a process restart, the resumed re-issue joins it, approval dispatches exactly once", async () => {
    const summary = "rm -rf p2build";
    const runsFile = join(dir, "chat-runs-p2.sqlite");
    const firstProcess = new ChatRunStore(runsFile);
    firstProcess.start({
      runId: "run_before_restart", traceId: "trace-p2", conversationId, ...identity,
    });
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary,
      payload: { kind: "command", argv: ["rm", "-rf", "p2build"] },
      runId: "run_before_restart", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    if (first.decision !== "pending") throw new Error("expected a pending request");
    firstProcess.finish("run_before_restart", "interrupted");

    // Process restart: a new store instance opens the same
    // journal (its orphan sweep runs); the permission row is
    // durable state and is untouched by it (cycle 126, R3).
    const secondProcess = new ChatRunStore(runsFile);
    expect(
      secondProcess
        .listForConversation(conversationId, identity.tenantId, identity.userId)
        .find((r) => r.runId === "run_before_restart")?.status,
    ).toBe("interrupted");
    expect(getPermissionRequest(identity, first.requestId)?.status).toBe("pending");

    // The resumed run re-issues the identical command: it joins
    // the surviving row instead of creating a second one.
    const reissue = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary,
      payload: { kind: "command", argv: ["rm", "-rf", "p2build"] },
      runId: "run_resumed", waitMs: 100,
    });
    expect(reissue).toEqual({ decision: "pending", requestId: first.requestId });
    expect(rowsFor(summary)).toHaveLength(1);

    // The user approves the one card; the dispatcher executes
    // the stored payload exactly once.
    decidePermissionRequest(identity, first.requestId, "allow_once");
    const dispatcher = fakeDispatcher();
    expect(await dispatchPermissionRequest(identity, first.requestId, dispatcher.deps)).toBe("executed");
    expect(dispatcher.executions).toHaveLength(1);
    expect(dispatcher.executions[0].id).toBe(first.requestId);
    expect(rowsFor(summary)).toHaveLength(1);
  });
});
