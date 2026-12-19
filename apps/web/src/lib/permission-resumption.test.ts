import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  projectCapabilitiesEndpoint,
  projectResultSignature,
  projectResultSignatureHeader,
  projectWorkerResultSignature,
} from "@orbaagent/shared/project-worker-protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getChatRunStore } from "./chat-runs";
import { authorizeBridgeTool } from "./permissions";
import {
  dispatchPermissionRequest,
  notePermissionDeniedIfRunEnded,
  sweepApprovedPermissions,
  sweepApprovedPermissionsOnStartup,
  sweepConversationPermissions,
  type PermissionResumptionDeps,
} from "./permission-resumption";
import {
  PERMISSION_REQUEST_TTL_MS,
  claimPermissionDispatch,
  createPermissionRequest,
  decidePermissionRequest,
  getPermissionRequest,
  listPermissionRequests,
  permissionRequestPayload,
  type PermissionPayload,
  type PermissionRequestRecord,
} from "./permissions-store";

/**
 * Cycle 126, R4: approval-driven resumption. A decision recorded
 * after the creating run ended must be EFFECTIVE — the stored
 * payload executes exactly once and the outcome is reported —
 * while denial and expiry never execute anything, and an
 * unknowable outcome is reported as unknown and never retried.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const conversationId = "session_1796963489094";

let dir: string;
let previousDb: string | undefined;
let previousRunsDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-perm-resumption-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  previousRunsDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "chat-runs.sqlite");
});

afterAll(() => {
  if (previousDb === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  if (previousRunsDb === undefined) delete process.env.ORBA_CHAT_RUNS_DB_FILE;
  else process.env.ORBA_CHAT_RUNS_DB_FILE = previousRunsDb;
  rmSync(dir, { recursive: true, force: true });
});

interface FakeWorld {
  executions: PermissionRequestRecord[];
  notes: Array<{ requestId: string; text: string }>;
  deps: PermissionResumptionDeps;
}

function fakeWorld(overrides: Partial<PermissionResumptionDeps> = {}): FakeWorld {
  const executions: PermissionRequestRecord[] = [];
  const notes: Array<{ requestId: string; text: string }> = [];
  return {
    executions,
    notes,
    deps: {
      execute: async (record) => {
        executions.push(record);
        return { ok: true, text: "The command you approved has run (exit 0)." };
      },
      postNote: (record, text) => {
        notes.push({ requestId: record.id, text });
      },
      // The creating runs in these tests are over; individual
      // tests override this to model a live in-band wait.
      isRunLive: () => false,
      ...overrides,
    },
  };
}

function makeApproved(
  id: string,
  payload: PermissionPayload,
  summary = "rm -rf /var/data",
): PermissionRequestRecord {
  const record = createPermissionRequest({
    id,
    identity,
    conversationId,
    tool: "project_run_command",
    summary,
    payload,
    runId: "run_already_over",
  });
  decidePermissionRequest(identity, id, "allow_once");
  return record;
}

describe("approval-driven resumption (cycle 126, R4)", () => {
  it("approval after run end executes the stored payload exactly once and reports the outcome", async () => {
    const world = fakeWorld();
    makeApproved("perm_resume_once", { kind: "command", argv: ["rm", "-rf", "/var/data"] });

    const outcome = await dispatchPermissionRequest(identity, "perm_resume_once", world.deps);
    expect(outcome).toBe("executed");
    expect(world.executions).toHaveLength(1);
    expect(world.executions[0].id).toBe("perm_resume_once");
    expect(world.notes).toEqual([
      { requestId: "perm_resume_once", text: "The command you approved has run (exit 0)." },
    ]);
    const stored = getPermissionRequest(identity, "perm_resume_once");
    expect(stored?.dispatchStatus).toBe("executed");
    expect(stored?.consumed).toBe(true);

    // A second dispatch attempt (duplicate sweep, repeated
    // trigger) is a no-op: the claim already landed.
    expect(await dispatchPermissionRequest(identity, "perm_resume_once", world.deps)).toBeNull();
    expect(await sweepApprovedPermissions(identity, {}, world.deps)).toBe(0);
    expect(world.executions).toHaveLength(1);
  });

  it("two concurrent dispatcher invocations execute once (the claim is the arbiter)", async () => {
    const world = fakeWorld();
    makeApproved("perm_resume_race", { kind: "command", argv: ["rm", "-rf", "/var/race"] });
    const [first, second] = await Promise.all([
      dispatchPermissionRequest(identity, "perm_resume_race", world.deps),
      dispatchPermissionRequest(identity, "perm_resume_race", world.deps),
    ]);
    expect([first, second].filter((o) => o === "executed")).toHaveLength(1);
    expect(world.executions).toHaveLength(1);
  });

  it("duplicate approval: the second decision is refused by the store and cannot re-dispatch", async () => {
    const world = fakeWorld();
    makeApproved("perm_resume_dupe", { kind: "command", argv: ["rm", "-rf", "/var/dupe"] });
    const again = decidePermissionRequest(identity, "perm_resume_dupe", "allow_once");
    expect(again?.status).toBe("allowed");
    expect(again?.decidedAt).not.toBeNull();
    // decidedAt is from the FIRST decision — decidePermissionRequest
    // returned the row unchanged rather than re-deciding it.
    const firstDecidedAt = again!.decidedAt;
    const third = decidePermissionRequest(identity, "perm_resume_dupe", "deny_once");
    expect(third?.decision).toBe("allow_once");
    expect(third?.decidedAt).toBe(firstDecidedAt);
    expect(await dispatchPermissionRequest(identity, "perm_resume_dupe", world.deps)).toBe("executed");
    expect(world.executions).toHaveLength(1);
  });

  it("an explicit denial never dispatches, in-band or after run end", async () => {
    const world = fakeWorld();
    createPermissionRequest({
      id: "perm_resume_denied",
      identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf /var/denied",
      payload: { kind: "command", argv: ["rm", "-rf", "/var/denied"] },
      runId: "run_already_over",
    });
    decidePermissionRequest(identity, "perm_resume_denied", "deny_once");
    expect(await dispatchPermissionRequest(identity, "perm_resume_denied", world.deps)).toBeNull();
    expect(await sweepApprovedPermissions(identity, {}, world.deps)).toBe(0);
    expect(world.executions).toHaveLength(0);
    // The run-ended denial is reported in the conversation by the
    // platform (the agent is gone); a live run's denial is not
    // double-reported.
    notePermissionDeniedIfRunEnded(identity, "perm_resume_denied", world.deps);
    expect(world.notes).toEqual([
      { requestId: "perm_resume_denied", text: "The operation you denied did not run." },
    ]);
    const liveWorld = fakeWorld({ isRunLive: () => true });
    notePermissionDeniedIfRunEnded(identity, "perm_resume_denied", liveWorld.deps);
    expect(liveWorld.notes).toHaveLength(0);
  });

  it("does not dispatch while the creating call is still inside its in-band wait", async () => {
    const waitingWorld = fakeWorld({ isRunLive: () => true });
    makeApproved("perm_resume_live", { kind: "command", argv: ["rm", "-rf", "/var/live"] });
    expect(await dispatchPermissionRequest(identity, "perm_resume_live", waitingWorld.deps)).toBeNull();
    expect(waitingWorld.executions).toHaveLength(0);
    // Once the wait is over, the same approval dispatches.
    const doneWorld = fakeWorld();
    expect(await dispatchPermissionRequest(identity, "perm_resume_live", doneWorld.deps)).toBe("executed");
    expect(doneWorld.executions).toHaveLength(1);
  });

  it("a live-run approval consumed by the poll is never double-executed by the dispatcher", async () => {
    const world = fakeWorld();
    const waiting = authorizeBridgeTool({
      ...identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf pollbuild",
      payload: { kind: "command", argv: ["rm", "-rf", "pollbuild"] },
      runId: "run_live_poll",
      waitMs: 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const mine = listPermissionRequests(identity, { conversationId }).find(
      (r) => r.summary === "rm -rf pollbuild",
    );
    expect(mine?.status).toBe("pending");
    decidePermissionRequest(identity, mine!.id, "allow_once");
    await expect(waiting).resolves.toEqual({ decision: "allow" });
    // The poll claimed the approval for its own execution; the
    // dispatcher must find nothing to do.
    expect(await dispatchPermissionRequest(identity, mine!.id, world.deps)).toBeNull();
    expect(world.executions).toHaveLength(0);
  });

  it("the stored payload round-trips untruncated (a >600-char command executes whole)", async () => {
    const world = fakeWorld();
    const longArgv = [
      "sh",
      "-c",
      `set -e; ${"echo staging chunk; ".repeat(60)}rm -rf /tmp/fs`,
    ];
    const summary = longArgv.join(" ");
    expect(summary.length).toBeGreaterThan(600);
    makeApproved("perm_resume_long", { kind: "command", argv: longArgv }, summary);
    const stored = getPermissionRequest(identity, "perm_resume_long");
    expect(stored?.summary.length).toBe(600); // display stays truncated
    expect(permissionRequestPayload(stored!)?.kind).toBe("command");
    await dispatchPermissionRequest(identity, "perm_resume_long", world.deps);
    expect(world.executions).toHaveLength(1);
    const executed = permissionRequestPayload(world.executions[0]);
    expect(executed).toEqual({ kind: "command", argv: longArgv });
  });

  it("a stored write payload round-trips untruncated and dispatches once (cycle 144)", async () => {
    const world = fakeWorld();
    const content = "body { color: red; }\n".repeat(400); // ~8.4 KB, over the summary display cap
    makeApproved(
      "perm_resume_write",
      { kind: "write", path: "site/styles.css", content },
      "Write site/styles.css",
    );
    const stored = getPermissionRequest(identity, "perm_resume_write");
    expect(permissionRequestPayload(stored!)).toEqual({
      kind: "write",
      path: "site/styles.css",
      content,
    });
    await dispatchPermissionRequest(identity, "perm_resume_write", world.deps);
    expect(world.executions).toHaveLength(1);
    expect(permissionRequestPayload(world.executions[0])).toEqual({
      kind: "write",
      path: "site/styles.css",
      content,
    });
  });

  it("a mid-dispatch crash reconciles to unknown at startup and is never retried", async () => {
    const world = fakeWorld();
    makeApproved("perm_resume_crash", { kind: "command", argv: ["rm", "-rf", "/var/crash"] });
    // Simulate the crash: the claim landed, the process died
    // before any outcome was recorded.
    const claimed = claimPermissionDispatch("perm_resume_crash");
    expect(claimed?.dispatchStatus).toBe("claimed");

    await sweepApprovedPermissionsOnStartup(world.deps);
    const stored = getPermissionRequest(identity, "perm_resume_crash");
    expect(stored?.dispatchStatus).toBe("unknown");
    expect(stored?.dispatchOutcome).toContain("will not be retried");
    expect(world.notes.some((n) => n.requestId === "perm_resume_crash")).toBe(true);
    // Later sweeps leave it alone — at-most-once with a truthful
    // unknown, never a silent second execution.
    expect(await sweepApprovedPermissions(identity, {}, world.deps)).toBe(0);
    expect(world.executions).toHaveLength(0);
  });

  it("an executor that throws records unknown, not a retryable failure", async () => {
    const world = fakeWorld({
      execute: async () => {
        throw new Error("transport died mid-dispatch");
      },
    });
    makeApproved("perm_resume_throw", { kind: "command", argv: ["rm", "-rf", "/var/throw"] });
    const outcome = await dispatchPermissionRequest(identity, "perm_resume_throw", world.deps);
    expect(outcome).toBe("unknown");
    expect(getPermissionRequest(identity, "perm_resume_throw")?.dispatchStatus).toBe("unknown");
    expect(await dispatchPermissionRequest(identity, "perm_resume_throw", world.deps)).toBeNull();
  });

  it("the conversation-open sweep reports TTL expiries and dispatches waiting approvals", async () => {
    const world = fakeWorld();
    makeApproved("perm_sweep_ready", { kind: "command", argv: ["rm", "-rf", "/var/ready"] });
    // The stale row is created (and aged) after the approval on
    // purpose: any store read lazily transitions a stale row,
    // and this test pins the designed primary path — the
    // conversation-open sweep is what transitions it, so the
    // sweep is what reports it.
    createPermissionRequest({
      id: "perm_sweep_stale",
      identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf /var/stale",
      payload: { kind: "command", argv: ["rm", "-rf", "/var/stale"] },
    });
    const db = new DatabaseSync(join(dir, "state.db"));
    db.prepare("UPDATE permission_requests SET created_at = ? WHERE id = ?")
      .run(Date.now() - PERMISSION_REQUEST_TTL_MS - 1_000, "perm_sweep_stale");
    db.close();

    await sweepConversationPermissions(identity, conversationId, world.deps);

    expect(getPermissionRequest(identity, "perm_sweep_stale")?.status).toBe("expired");
    expect(world.notes.some((n) => n.requestId === "perm_sweep_stale" && n.text.includes("did not run"))).toBe(true);
    expect(world.executions.map((r) => r.id)).toEqual(["perm_sweep_ready"]);
    // The expired operation never executed.
    expect(world.executions.some((r) => r.id === "perm_sweep_stale")).toBe(false);
  });

  it("the default note channel journals the outcome into the conversation", async () => {
    const { defaultResumptionDeps } = await import("./permission-resumption");
    const defaults = defaultResumptionDeps();
    const executions: PermissionRequestRecord[] = [];
    const deps: PermissionResumptionDeps = {
      ...defaults,
      isRunLive: () => false,
      execute: async (record) => {
        executions.push(record);
        return { ok: true, text: "The command you approved has run (exit 0)." };
      },
    };
    makeApproved("perm_resume_note", { kind: "command", argv: ["rm", "-rf", "/var/note"] });
    expect(await dispatchPermissionRequest(identity, "perm_resume_note", deps)).toBe("executed");
    const runs = getChatRunStore()!.listForConversation(conversationId, identity.tenantId, identity.userId);
    const note = runs.find((r) => r.runId === "perm_dispatch_perm_resume_note");
    expect(note?.status).toBe("completed");
    expect(note?.text).toContain("has run (exit 0)");
  });
});

describe("bridge-level resumption through the signed worker protocol", () => {
  it("an approved command executes through the worker exactly once", async () => {
    const workerIdentity = { tenantId: "tenant", userId: "owner" };
    const key = randomBytes(32);
    const keyFile = join(dir, "worker-secret");
    await writeFile(keyFile, key);
    const savedEnv = {
      ORBA_PROJECT_WORKER_ENABLED: process.env.ORBA_PROJECT_WORKER_ENABLED,
      ORBA_PROJECT_WORKER_ORIGIN: process.env.ORBA_PROJECT_WORKER_ORIGIN,
      ORBA_PROJECT_WORKER_KEY_FILE: process.env.ORBA_PROJECT_WORKER_KEY_FILE,
      ORBA_PROJECT_WORKER_TENANT: process.env.ORBA_PROJECT_WORKER_TENANT,
      ORBA_PROJECT_WORKER_USER: process.env.ORBA_PROJECT_WORKER_USER,
    };
    process.env.ORBA_PROJECT_WORKER_ENABLED = "true";
    process.env.ORBA_PROJECT_WORKER_ORIGIN = "https://worker.example";
    process.env.ORBA_PROJECT_WORKER_KEY_FILE = keyFile;
    process.env.ORBA_PROJECT_WORKER_TENANT = "tenant";
    process.env.ORBA_PROJECT_WORKER_USER = "owner";

    let commandDispatches = 0;
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      const command = JSON.parse(String(init.body));
      if (String(url) === "https://worker.example" + projectCapabilitiesEndpoint) {
        const payload = JSON.stringify({
          requestId: command.requestId,
          capabilities: { executables: ["node"], versions: { node: "v22.11.0" } },
        });
        return new Response(payload, {
          headers: {
            [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, payload).toString("hex"),
          },
        });
      }
      commandDispatches += 1;
      const result = JSON.stringify({
        requestId: command.requestId,
        result: { code: 3, signal: null, stdout: { text: "" }, stderr: { text: "boom" } },
      });
      return new Response(result, {
        headers: { [projectResultSignatureHeader]: projectResultSignature(key, result).toString("hex") },
      });
    });
    vi.stubGlobal("fetch", transport);
    try {
      createPermissionRequest({
        id: "perm_bridge_e2e",
        identity: workerIdentity,
        conversationId: "session_1760000000000",
        tool: "project_run_command",
        summary: "node --test",
        payload: { kind: "command", argv: ["node", "--test"] },
        runId: "run_finished_before_approval",
      });
      decidePermissionRequest(workerIdentity, "perm_bridge_e2e", "allow_once");

      const { defaultResumptionDeps } = await import("./permission-resumption");
      const notes: string[] = [];
      const deps: PermissionResumptionDeps = {
        ...defaultResumptionDeps(),
        isRunLive: () => false,
        postNote: (_record, text) => {
          notes.push(text);
        },
      };
      const outcome = await dispatchPermissionRequest(workerIdentity, "perm_bridge_e2e", deps);
      // The stub worker exits 3: the dispatch is recorded as a
      // failed execution — but it RAN, exactly once, with the
      // stored argv, and the note tells the user the truth.
      expect(outcome).toBe("failed");
      expect(commandDispatches).toBe(1);
      expect(notes).toEqual(["The command you approved ran and failed (exit 3)."]);
      const stored = getPermissionRequest(workerIdentity, "perm_bridge_e2e");
      expect(stored?.dispatchStatus).toBe("failed");
      // No second execution on a repeated trigger.
      expect(await dispatchPermissionRequest(workerIdentity, "perm_bridge_e2e", deps)).toBeNull();
      expect(commandDispatches).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
