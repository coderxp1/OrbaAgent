import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeBridgeTool, destructiveCoreKey } from "./permissions";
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
 * Cycle 128: canonical destructive-core join. Cycle 127 joins a
 * re-issued call only when its command text is byte-identical.
 * The live re-proof on c49c7a2 showed the resumed agent
 * re-issuing the SAME operation with different read-only
 * segments around the destructive core:
 *   original: sh -c rm -rf retest-drafts; echo exit=$?; ls -la;
 *             test -e retest-drafts && echo STILL_EXISTS || echo GONE
 *   resumed:  sh -c rm -rf retest-drafts && ls -la
 * and two pending cards resulted. A re-issue whose destructive
 * core (tool + sorted normalized operand set of the single
 * recursive rm) matches a live request's stored core key now
 * joins that request; the already-dispatched guard applies by
 * core key too. Genuinely different side effects — a different
 * operand, a second destructive segment, a non-read-only extra
 * segment — never join.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-permissions-core-join-"));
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

function allRows(conversationId: string): PermissionRequestRecord[] {
  return listPermissionRequests(identity, { conversationId });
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

const LIVE_ORIGINAL =
  "sh -c rm -rf retest-drafts; echo exit=$?; ls -la; test -e retest-drafts && echo STILL_EXISTS || echo GONE";
const LIVE_RESUMED = "sh -c rm -rf retest-drafts && ls -la";

describe("destructiveCoreKey (cycle 128)", () => {
  it("gives the live original and the live resumed variant the same key", () => {
    const original = destructiveCoreKey("project_run_command", LIVE_ORIGINAL);
    const resumed = destructiveCoreKey("project_run_command", LIVE_RESUMED);
    expect(original).not.toBeNull();
    expect(resumed).toBe(original);
  });

  it("is insensitive to operand order and to ./ and trailing-slash spelling", () => {
    expect(destructiveCoreKey("project_run_command", "rm -rf beta alpha; ls")).toBe(
      destructiveCoreKey("project_run_command", "rm -rf alpha beta && pwd"),
    );
    expect(destructiveCoreKey("project_run_command", "rm -rf ./drafts/")).toBe(
      destructiveCoreKey("project_run_command", "rm -rf drafts && ls -la"),
    );
  });

  it("differs for a different operand", () => {
    expect(destructiveCoreKey("project_run_command", "rm -rf retest-drafts; ls")).not.toBe(
      destructiveCoreKey("project_run_command", "rm -rf other-dir; ls"),
    );
  });

  it("is null for zero or two destructive segments and for non-read-only extras", () => {
    expect(destructiveCoreKey("project_run_command", "ls -la; pwd")).toBeNull();
    expect(destructiveCoreKey("project_run_command", "rm -rf a && rm -rf b")).toBeNull();
    expect(destructiveCoreKey("project_run_command", "rm -rf a; chmod -R 777 .")).toBeNull();
    expect(destructiveCoreKey("project_run_command", "rm -rf a; touch marker")).toBeNull();
    expect(destructiveCoreKey("project_run_command", "rm -rf a; rm -f stray")).toBeNull();
    expect(destructiveCoreKey("project_run_command", "rm -f onlyfile; ls")).toBeNull();
    // A separator inside quotes does not invent a segment, and
    // the rm named inside the quoted string is not read-only.
    expect(destructiveCoreKey("project_run_command", 'rm -rf a; echo "x; rm -rf b"')).toBeNull();
    // A redirect attached to the rm segment is not a clean core.
    expect(destructiveCoreKey("project_run_command", "rm -rf a > out.txt; ls")).toBeNull();
  });

  it("is always null for project_patch_file", () => {
    expect(destructiveCoreKey("project_patch_file", "rm -rf a")).toBeNull();
  });
});

describe("authorizeBridgeTool destructive-core joining (cycle 128)", () => {
  it("the exact live pair produces ONE row, released by one decision through one execution path", async () => {
    const conversationId = "session_1797000000128a";
    const first = authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: LIVE_ORIGINAL,
      payload: { kind: "command", argv: ["sh", "-c", "rm -rf retest-drafts; echo exit=$?; ls -la; test -e retest-drafts && echo STILL_EXISTS || echo GONE"] },
      runId: "run_original", waitMs: 10_000,
    });
    await sleep(300);
    // The resumed run re-issues the same operation with shorter
    // command text: different summary hash, same core key.
    const second = authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: LIVE_RESUMED,
      payload: { kind: "command", argv: ["sh", "-c", "rm -rf retest-drafts && ls -la"] },
      runId: "run_resumed", waitMs: 10_000,
    });
    await sleep(300);
    const rows = allRows(conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].summary).toBe(LIVE_ORIGINAL);
    expect(rows[0].coreKey).toBe(
      destructiveCoreKey("project_run_command", LIVE_ORIGINAL),
    );

    decidePermissionRequest(identity, rows[0].id, "allow_once");
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    // One approval, one claim winner: exactly one execution
    // path, the other waiter is told the operation is handled.
    const decisions = [firstOutcome.decision, secondOutcome.decision].sort();
    expect(decisions).toEqual(["allow", "pending"]);
    expect(getPermissionRequest(identity, rows[0].id)?.consumed).toBe(true);
    expect(allRows(conversationId)).toHaveLength(1);
  });

  it("same operands in a different order with different read-only suffixes joins the pending row", async () => {
    const conversationId = "session_1797000000128b";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "rm -rf alpha beta; ls -la", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    if (first.decision !== "pending") throw new Error("expected a pending request");

    const variant = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "rm -rf beta alpha && pwd", waitMs: 100,
    });
    expect(variant).toEqual({ decision: "pending", requestId: first.requestId });
    expect(allRows(conversationId)).toHaveLength(1);
  });

  it("a different operand does NOT join: the variant creates its own row", async () => {
    const conversationId = "session_1797000000128c";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "rm -rf retest-drafts; ls -la", waitMs: 100,
    });
    const variant = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "rm -rf other-dir; ls -la", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    expect(variant.decision).toBe("pending");
    if (first.decision !== "pending" || variant.decision !== "pending")
      throw new Error("expected pending requests");
    expect(variant.requestId).not.toBe(first.requestId);
    expect(allRows(conversationId)).toHaveLength(2);
  });

  it("a second command whose extra segment is destructive does NOT join", async () => {
    const conversationId = "session_1797000000128d";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "rm -rf dualcore; ls -la", waitMs: 100,
    });
    const second = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "rm -rf dualcore && rm -rf othercore", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    expect(second.decision).toBe("pending");
    if (first.decision !== "pending" || second.decision !== "pending")
      throw new Error("expected pending requests");
    expect(second.requestId).not.toBe(first.requestId);
    const rows = allRows(conversationId);
    expect(rows).toHaveLength(2);
    // The two-destructive-segment command has no core key at all.
    expect(rows.find((r) => r.id === second.requestId)?.coreKey).toBeNull();
  });

  it("core-key dispatched guard: after approval and dispatch, a variant re-issue creates no row and executes nothing", async () => {
    const conversationId = "session_1797000000128e";
    const original = "sh -c rm -rf coredispatch; ls -la";
    const variant = "sh -c rm -rf coredispatch && ls -la";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: original,
      payload: { kind: "command", argv: ["sh", "-c", "rm -rf coredispatch; ls -la"] },
      runId: "run_finished", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    if (first.decision !== "pending") throw new Error("expected a pending request");
    decidePermissionRequest(identity, first.requestId, "allow_once");

    const dispatcher = fakeDispatcher();
    expect(await dispatchPermissionRequest(identity, first.requestId, dispatcher.deps)).toBe("executed");
    expect(dispatcher.executions).toHaveLength(1);
    // The dispatch payload is the ORIGINAL row's stored payload.
    expect(dispatcher.executions[0].summary).toBe(original);

    const reissue = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: variant,
      payload: { kind: "command", argv: ["sh", "-c", "rm -rf coredispatch && ls -la"] },
      runId: "run_resumed", waitMs: 100,
    });
    expect(reissue).toEqual({ decision: "pending", requestId: first.requestId });
    expect(allRows(conversationId)).toHaveLength(1);
    expect(await dispatchPermissionRequest(identity, first.requestId, dispatcher.deps)).toBeNull();
    expect(dispatcher.executions).toHaveLength(1);
  });

  it("a denied original is never core-joined: the variant re-issue creates a fresh row", async () => {
    const conversationId = "session_1797000000128f";
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "sh -c rm -rf coredenied; ls -la", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    if (first.decision !== "pending") throw new Error("expected a pending request");
    decidePermissionRequest(identity, first.requestId, "deny_once");

    const variant = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command",
      summary: "sh -c rm -rf coredenied && ls -la", waitMs: 100,
    });
    expect(variant.decision).toBe("pending");
    if (variant.decision !== "pending") throw new Error("expected a pending request");
    expect(variant.requestId).not.toBe(first.requestId);
    const rows = allRows(conversationId);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === first.requestId)?.status).toBe("denied");
    expect(rows.find((r) => r.id === variant.requestId)?.status).toBe("pending");
  });
});
