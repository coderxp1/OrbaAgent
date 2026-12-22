import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatRunStore, getChatRunStore } from "./chat-runs";
import { authorizeBridgeTool } from "./permissions";
import {
  createPermissionRequest,
  createTaskGrant,
  decidePermissionRequest,
  endTaskGrantsForRun,
  getPermissionRequest,
  getTaskGrant,
  getToolPolicy,
  listPermissionRequests,
  listTaskGrants,
  setToolPolicy,
} from "./permissions-store";

/**
 * Core engine F2 (CORE-ENGINE-DESIGN.md §2): the task-scoped
 * grant. A card decision of "Allow for this task" / "Deny for
 * this task" writes a run-scoped policy override that later
 * gated calls in the same run consult instead of asking again.
 * The grant's lifetime is the run's lifetime (read from the
 * chat-run journal at authorization time) under a 24 h hard
 * cap, and it lives strictly below the standing policy: a
 * standing deny is never overridden.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const otherIdentity = { tenantId: "tenant-a", userId: "user-b" };
const conversationId = "session_1796999000001";
const tool = "project_run_command";

let dir: string;
let stateDb: string;
let runsDb: string;
let previousStateDb: string | undefined;
let previousRunsDb: string | undefined;
let runs: ChatRunStore;

function startRun(runId: string, conv = conversationId): void {
  runs.start({ runId, traceId: `trace-${runId}`, conversationId: conv, ...identity });
}

function makeRequest(id: string, runId: string | undefined, summary: string, who = identity) {
  return createPermissionRequest({
    id,
    identity: who,
    conversationId,
    tool,
    summary,
    runId,
  });
}

function gatedCall(runId: string, summary: string, who = identity) {
  return authorizeBridgeTool({
    ...who,
    conversationId,
    tool,
    summary,
    runId,
    waitMs: 100,
  });
}

function requestCount(): number {
  return listPermissionRequests(identity, { conversationId, limit: 100 }).length;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-task-grants-"));
  stateDb = join(dir, "state.db");
  runsDb = join(dir, "chat-runs.sqlite");
  previousStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  previousRunsDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = stateDb;
  process.env.ORBA_CHAT_RUNS_DB_FILE = runsDb;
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

describe("task grants (core engine F2)", () => {
  it("an allow_task decision writes a run-scoped grant and no standing policy", () => {
    startRun("run_grant_a");
    const request = makeRequest("perm_grant_a", "run_grant_a", "rm -rf build");
    const decided = decidePermissionRequest(identity, request.id, "allow_task");
    expect(decided?.status).toBe("allowed");
    expect(decided?.decision).toBe("allow_task");

    const grant = getTaskGrant(identity, "run_grant_a", tool);
    expect(grant?.mode).toBe("allow");
    expect(grant?.runId).toBe("run_grant_a");
    expect(grant?.conversationId).toBe(conversationId);
    expect(grant?.expiresAt).toBeGreaterThan(grant!.createdAt);
    // "For this task" is not "always": Settings policy is untouched.
    expect(getToolPolicy(identity, tool)).toBeNull();
  });

  it("the grant releases later gated calls in the run without new cards", async () => {
    const before = requestCount();
    // A different destructive operation, same tool, same run:
    // the grant covers the tool for the task, not one summary.
    await expect(gatedCall("run_grant_a", "rm -rf dist")).resolves.toEqual({ decision: "allow" });
    await expect(gatedCall("run_grant_a", "git reset --hard HEAD")).resolves.toEqual({
      decision: "allow",
    });
    expect(requestCount()).toBe(before);
  });

  it("the grant expires when the run ends: the next call asks again", async () => {
    runs.finish("run_grant_a", "completed");
    // The stored row still exists (the store does not track run
    // lifetimes) — it is the use-time liveness check that makes
    // it inert.
    expect(getTaskGrant(identity, "run_grant_a", tool)?.mode).toBe("allow");
    const outcome = await gatedCall("run_grant_a", "rm -rf build");
    expect(outcome.decision).toBe("pending");
    const requests = listPermissionRequests(identity, { conversationId });
    expect(requests.some((r) => r.status === "pending" && r.summary === "rm -rf build")).toBe(true);
  });

  it("an interrupted run's grant is inert, and revives when the run resumes", async () => {
    startRun("run_grant_b");
    const request = makeRequest("perm_grant_b", "run_grant_b", "rm -rf cache");
    decidePermissionRequest(identity, request.id, "allow_task");
    await expect(gatedCall("run_grant_b", "rm -rf cache")).resolves.toEqual({ decision: "allow" });

    // Process restart: a fresh store over the same journal marks
    // the still-"running" run interrupted (its constructor sweep).
    new ChatRunStore(runsDb);
    const interrupted = await gatedCall("run_grant_b", "rm -rf cache");
    expect(interrupted.decision).toBe("pending");

    // The resume driver starts the same run id again: the task
    // itself resumed, so its grant applies again.
    startRun("run_grant_b");
    await expect(gatedCall("run_grant_b", "rm -rf cache")).resolves.toEqual({ decision: "allow" });
    runs.finish("run_grant_b", "completed");
  });

  it("the 24 h hard cap ends a grant even while its run is still running", async () => {
    startRun("run_grant_c");
    createTaskGrant(identity, {
      conversationId,
      runId: "run_grant_c",
      tool,
      mode: "allow",
    });
    expect(getTaskGrant(identity, "run_grant_c", tool)?.mode).toBe("allow");
    const db = new DatabaseSync(stateDb);
    db.prepare("UPDATE task_grants SET expires_at = ? WHERE run_id = ?").run(
      Date.now() - 1_000,
      "run_grant_c",
    );
    db.close();
    // Lazily deleted on read, and the call falls back to asking.
    expect(getTaskGrant(identity, "run_grant_c", tool)).toBeNull();
    const outcome = await gatedCall("run_grant_c", "rm -rf capped");
    expect(outcome.decision).toBe("pending");
    runs.finish("run_grant_c", "completed");
  });

  it("denial precedence: a task allow grant never overrides a standing deny", async () => {
    startRun("run_grant_d");
    const request = makeRequest("perm_grant_d", "run_grant_d", "rm -rf build");
    decidePermissionRequest(identity, request.id, "allow_task");
    await expect(gatedCall("run_grant_d", "rm -rf build")).resolves.toEqual({ decision: "allow" });

    // The user then blocks the tool outright in Settings. The
    // standing deny is the higher layer: the grant, though live
    // and unexpired, no longer releases anything.
    setToolPolicy(identity, tool, "deny");
    const outcome = await gatedCall("run_grant_d", "rm -rf build");
    expect(outcome.decision).toBe("deny");
    if (outcome.decision === "deny") expect(outcome.reason).toContain("permission settings");
    setToolPolicy(identity, tool, null);
    runs.finish("run_grant_d", "completed");
  });

  it("a deny_task decision refuses later gated calls in the run without re-asking", async () => {
    startRun("run_grant_e");
    const request = makeRequest("perm_grant_e", "run_grant_e", "rm -rf build");
    const decided = decidePermissionRequest(identity, request.id, "deny_task");
    expect(decided?.status).toBe("denied");
    expect(getTaskGrant(identity, "run_grant_e", tool)?.mode).toBe("deny");
    expect(getToolPolicy(identity, tool)).toBeNull();

    const before = requestCount();
    const outcome = await gatedCall("run_grant_e", "rm -rf other");
    expect(outcome.decision).toBe("deny");
    if (outcome.decision === "deny") expect(outcome.reason).toContain("for this task");
    // No second card for a question already answered for this task.
    expect(requestCount()).toBe(before);
    runs.finish("run_grant_e", "completed");
  });

  it("routine (non-gated) calls are untouched by a task deny grant", async () => {
    startRun("run_grant_f");
    createTaskGrant(identity, {
      conversationId,
      runId: "run_grant_f",
      tool,
      mode: "deny",
    });
    // Default policy asks only about destructive commands; a
    // read-only listing never reaches the decision point, so the
    // task deny does not block it.
    await expect(gatedCall("run_grant_f", "ls -la")).resolves.toEqual({ decision: "allow" });
    runs.finish("run_grant_f", "completed");
  });

  it("the latest task decision in a run replaces the earlier one", async () => {
    startRun("run_grant_g");
    decidePermissionRequest(
      identity,
      makeRequest("perm_grant_g1", "run_grant_g", "rm -rf one").id,
      "allow_task",
    );
    await expect(gatedCall("run_grant_g", "rm -rf one")).resolves.toEqual({ decision: "allow" });
    decidePermissionRequest(
      identity,
      makeRequest("perm_grant_g2", "run_grant_g", "rm -rf two").id,
      "deny_task",
    );
    expect(getTaskGrant(identity, "run_grant_g", tool)?.mode).toBe("deny");
    const denied = await gatedCall("run_grant_g", "rm -rf three");
    expect(denied.decision).toBe("deny");
    decidePermissionRequest(
      identity,
      makeRequest("perm_grant_g3", "run_grant_g", "rm -rf four").id,
      "allow_task",
    );
    await expect(gatedCall("run_grant_g", "rm -rf five")).resolves.toEqual({ decision: "allow" });
    runs.finish("run_grant_g", "completed");
  });

  it("allow_once creates no grant: it spends once, then the same call asks again", async () => {
    startRun("run_grant_h");
    const request = makeRequest("perm_grant_h", "run_grant_h", "rm -rf once-only");
    decidePermissionRequest(identity, request.id, "allow_once");
    expect(getTaskGrant(identity, "run_grant_h", tool)).toBeNull();

    // The stored one-shot releases the identical call exactly once…
    await expect(gatedCall("run_grant_h", "rm -rf once-only")).resolves.toEqual({
      decision: "allow",
    });
    expect(getPermissionRequest(identity, request.id)?.consumed).toBe(true);
    // …and with no task grant behind it, the next identical call
    // is a fresh question.
    const second = await gatedCall("run_grant_h", "rm -rf once-only");
    expect(second.decision).toBe("pending");
    runs.finish("run_grant_h", "completed");
  });

  it("a task grant does not burn a stored one-shot grant for the same operation", async () => {
    startRun("run_grant_i");
    const oneShot = makeRequest("perm_grant_i1", "run_grant_i", "rm -rf shared");
    decidePermissionRequest(identity, oneShot.id, "allow_once");
    const taskCard = makeRequest("perm_grant_i2", "run_grant_i", "rm -rf unrelated");
    decidePermissionRequest(identity, taskCard.id, "allow_task");

    // The task grant releases the call first; the one-shot for
    // the identical operation stays unspent behind it.
    await expect(gatedCall("run_grant_i", "rm -rf shared")).resolves.toEqual({ decision: "allow" });
    expect(getPermissionRequest(identity, oneShot.id)?.consumed).toBe(false);

    // After the run ends the grant is inert, and the preserved
    // one-shot is what releases the re-issued call — once.
    runs.finish("run_grant_i", "completed");
    await expect(gatedCall("run_grant_i", "rm -rf shared")).resolves.toEqual({ decision: "allow" });
    expect(getPermissionRequest(identity, oneShot.id)?.consumed).toBe(true);
  });

  it("a task decision on a request with no run id records no grant", () => {
    const request = makeRequest("perm_grant_j", undefined, "rm -rf orphan");
    const decided = decidePermissionRequest(identity, request.id, "allow_task");
    expect(decided?.status).toBe("allowed");
    expect(decided?.decision).toBe("allow_task");
    expect(
      listTaskGrants(identity).filter((g) => g.conversationId === conversationId && g.runId === ""),
    ).toEqual([]);
    // No grant rows were minted for any run by this decision.
    expect(listTaskGrants(otherIdentity)).toEqual([]);
  });

  it("grants do not leak across runs or across users", async () => {
    startRun("run_grant_k1");
    startRun("run_grant_k2");
    createTaskGrant(identity, {
      conversationId,
      runId: "run_grant_k1",
      tool,
      mode: "allow",
    });
    const otherRun = await gatedCall("run_grant_k2", "rm -rf build");
    expect(otherRun.decision).toBe("pending");
    const otherUser = await authorizeBridgeTool({
      ...otherIdentity,
      conversationId,
      tool,
      summary: "rm -rf build",
      runId: "run_grant_k1",
      waitMs: 100,
    });
    expect(otherUser.decision).toBe("pending");
    runs.finish("run_grant_k1", "completed");
    runs.finish("run_grant_k2", "completed");
  });

  it("endTaskGrantsForRun removes exactly that run's grants", () => {
    createTaskGrant(identity, { conversationId, runId: "run_cleanup_1", tool, mode: "allow" });
    createTaskGrant(identity, {
      conversationId,
      runId: "run_cleanup_1",
      tool: "project_patch_file",
      mode: "deny",
    });
    createTaskGrant(identity, { conversationId, runId: "run_cleanup_2", tool, mode: "allow" });
    expect(endTaskGrantsForRun("run_cleanup_1")).toBe(2);
    expect(listTaskGrants(identity, "run_cleanup_1")).toEqual([]);
    expect(listTaskGrants(identity, "run_cleanup_2")).toHaveLength(1);
    expect(endTaskGrantsForRun("run_cleanup_1")).toBe(0);
    endTaskGrantsForRun("run_cleanup_2");
  });
});
