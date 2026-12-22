import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ChatRunStore, admitRun } from "./chat-runs";

/**
 * Run-concurrency guard (security program; spec
 * run-concurrency-guard-SPEC.md §5, store level). The route-level
 * shapes live in route.run-admission.test.ts; here the journal
 * itself must prove: a duplicate turn never starts twice, a
 * different turn never overlaps an active run, the key is scoped
 * per (tenant, user, conversation), a crash between start and
 * completion resolves to attach + resume-driver continuation
 * (never a blind second start), and the resumable window's
 * expiry releases the conversation.
 */

const dirs: string[] = [];
function journalFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-chat-runs-admission-"));
  dirs.push(dir);
  return join(dir, "runs.sqlite");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const owner = { tenantId: "tenant-1", userId: "user-1" };
const conversationId = "session_1796828825006";
let seq = 0;
function candidate(
  key: string | null,
  overrides: Partial<{
    runId: string;
    traceId: string;
    conversationId: string;
    tenantId: string;
    userId: string;
  }> = {},
) {
  seq += 1;
  return {
    runId: overrides.runId ?? `run_cand_${seq}`,
    traceId: overrides.traceId ?? `trace-cand-${seq}`,
    conversationId: overrides.conversationId ?? conversationId,
    tenantId: overrides.tenantId ?? owner.tenantId,
    userId: overrides.userId ?? owner.userId,
    clientRequestId: key,
  };
}
function records(
  store: ChatRunStore,
  conv = conversationId,
  tenant = owner.tenantId,
  user = owner.userId,
) {
  return store.listForConversation(conv, tenant, user);
}

describe("admitRun: idempotent turn identity", () => {
  it("starts the first turn and persists its client request id", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate("req-turn-1");
    expect(admitRun(store, first)).toEqual({ action: "start" });
    const [record] = records(store);
    expect(record.runId).toBe(first.runId);
    expect(record.status).toBe("running");
    expect(record.clientRequestId).toBe("req-turn-1");
  });

  it("double submit: the same turn POSTed while running attaches; exactly one record exists", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate("req-turn-1");
    expect(admitRun(store, first)).toEqual({ action: "start" });
    const second = candidate("req-turn-1");
    expect(admitRun(store, second)).toEqual({
      action: "attach",
      runId: first.runId,
      traceId: first.traceId,
    });
    expect(records(store)).toHaveLength(1);
  });

  it("retry after the original completed attaches to the recorded outcome; no new run", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate("req-turn-1");
    admitRun(store, first);
    store.finish(first.runId, "completed");
    expect(admitRun(store, candidate("req-turn-1"))).toEqual({
      action: "attach",
      runId: first.runId,
      traceId: first.traceId,
    });
    expect(records(store)).toHaveLength(1);
  });

  it("retry after the original failed or was cancelled attaches as well (terminal is terminal)", () => {
    const store = new ChatRunStore(journalFile());
    const failed = candidate("req-turn-failed");
    admitRun(store, failed);
    store.finish(failed.runId, "failed");
    expect(admitRun(store, candidate("req-turn-failed"))).toMatchObject({
      action: "attach",
      runId: failed.runId,
    });

    const cancelled = candidate("req-turn-cancelled");
    admitRun(store, cancelled);
    store.finish(cancelled.runId, "cancelled");
    expect(admitRun(store, candidate("req-turn-cancelled"))).toMatchObject({
      action: "attach",
      runId: cancelled.runId,
    });
    expect(records(store)).toHaveLength(2);
  });
});

describe("admitRun: single active run per conversation", () => {
  it("a different turn while a run is active conflicts, naming the active run; no second record", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate("req-turn-1");
    admitRun(store, first);
    const decision = admitRun(store, candidate("req-turn-2"));
    expect(decision).toEqual({
      action: "conflict",
      runId: first.runId,
      traceId: first.traceId,
      startedAt: records(store)[0].createdAt,
    });
    expect(records(store)).toHaveLength(1);
  });

  it("a new turn after the previous run reached a terminal state starts normally", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate("req-turn-1");
    admitRun(store, first);
    store.finish(first.runId, "completed");
    expect(admitRun(store, candidate("req-turn-2"))).toEqual({ action: "start" });
    expect(records(store)).toHaveLength(2);
  });

  it("cancel then immediate new turn: starts; the cancelled run is untouched", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate("req-turn-1");
    admitRun(store, first);
    store.finish(first.runId, "cancelled");
    expect(admitRun(store, candidate("req-turn-2"))).toEqual({ action: "start" });
    const [cancelled] = records(store);
    expect(cancelled.status).toBe("cancelled");
  });

  it("turns without a client request id still cannot overlap, and sequence normally after terminal", () => {
    const store = new ChatRunStore(journalFile());
    const first = candidate(null);
    expect(admitRun(store, first)).toEqual({ action: "start" });
    expect(admitRun(store, candidate(null))).toMatchObject({
      action: "conflict",
      runId: first.runId,
    });
    store.finish(first.runId, "completed");
    expect(admitRun(store, candidate(null))).toEqual({ action: "start" });
  });
});

describe("admitRun: idempotency-key scoping", () => {
  it("the same key in a different conversation starts (the guard is per-conversation)", () => {
    const store = new ChatRunStore(journalFile());
    admitRun(store, candidate("req-turn-1"));
    expect(
      admitRun(store, candidate("req-turn-1", { conversationId: "session_1796828825999" })),
    ).toEqual({ action: "start" });
  });

  it("the same key and conversation under a different user starts", () => {
    const store = new ChatRunStore(journalFile());
    admitRun(store, candidate("req-turn-1"));
    expect(admitRun(store, candidate("req-turn-1", { userId: "user-2" }))).toEqual({
      action: "start",
    });
  });

  it("the same key and conversation under a different tenant starts", () => {
    const store = new ChatRunStore(journalFile());
    admitRun(store, candidate("req-turn-1"));
    expect(admitRun(store, candidate("req-turn-1", { tenantId: "tenant-2" }))).toEqual({
      action: "start",
    });
  });

  it("an active run in another conversation does not conflict", () => {
    const store = new ChatRunStore(journalFile());
    admitRun(store, candidate("req-turn-1", { conversationId: "session_1796828825001" }));
    expect(
      admitRun(store, candidate("req-turn-2", { conversationId: "session_1796828825002" })),
    ).toEqual({ action: "start" });
  });
});

describe("admitRun: crash between start and completion (spec §5.7)", () => {
  it("a process death marks the run interrupted; admission attaches the retry and conflicts a new turn; the resume driver's continuation is the only second record", () => {
    const file = journalFile();
    const firstProcess = new ChatRunStore(file);
    const turn = candidate("req-turn-1");
    expect(admitRun(firstProcess, turn)).toEqual({ action: "start" });

    // Process dies mid-run; the next process opens the journal and
    // its boot sweep records the run as interrupted.
    const secondProcess = new ChatRunStore(file);
    const [interrupted] = records(secondProcess);
    expect(interrupted.status).toBe("interrupted");

    // The client's retry of the same turn attaches — admission
    // never double-starts an interrupted turn.
    expect(admitRun(secondProcess, candidate("req-turn-1"))).toEqual({
      action: "attach",
      runId: turn.runId,
      traceId: turn.traceId,
    });
    // A genuinely new turn conflicts: the interrupted run is owned
    // by the resume driver, and starting beside it would race the
    // resumption.
    expect(admitRun(secondProcess, candidate("req-turn-2"))).toMatchObject({
      action: "conflict",
      runId: turn.runId,
    });
    expect(records(secondProcess)).toHaveLength(1);

    // The resume driver claims the interruption exactly once and
    // re-drives it as a new record under the same trace + key.
    expect(secondProcess.claimResume(turn.runId)).toBe(true);
    expect(secondProcess.claimResume(turn.runId)).toBe(false);
    const resumed = candidate("req-turn-1", { runId: "run_resumed_1", traceId: turn.traceId });
    secondProcess.start(resumed);
    const all = records(secondProcess);
    expect(all).toHaveLength(2);
    expect(all.filter((r) => r.status === "running").map((r) => r.runId)).toEqual([
      "run_resumed_1",
    ]);
    expect(all[1].clientRequestId).toBe("req-turn-1");

    // A retry arriving now attaches to the RESUMED record (the
    // newest record for the key), not the interrupted original.
    expect(admitRun(secondProcess, candidate("req-turn-1"))).toEqual({
      action: "attach",
      runId: "run_resumed_1",
      traceId: turn.traceId,
    });
  });

  it("an interrupted run aged out of the resume window no longer blocks a new turn", () => {
    const file = journalFile();
    const firstProcess = new ChatRunStore(file);
    const turn = candidate("req-turn-1");
    admitRun(firstProcess, turn);
    const secondProcess = new ChatRunStore(file);
    expect(
      secondProcess.listInterruptedResumable(owner.tenantId, owner.userId, conversationId),
    ).toHaveLength(1);

    // Age the interruption past the 24 h resume window.
    const db = new DatabaseSync(file);
    db.prepare("UPDATE chat_runs SET finished_at = ? WHERE run_id = ?").run(
      Date.now() - 25 * 60 * 60_000,
      turn.runId,
    );
    db.close();

    expect(
      secondProcess.listInterruptedResumable(owner.tenantId, owner.userId, conversationId),
    ).toEqual([]);
    // The conversation is free again: a new turn starts. (The same
    // turn's own retry still attaches to its recorded history —
    // a genuine re-ask is a new client request id by design.)
    expect(admitRun(secondProcess, candidate("req-turn-1"))).toMatchObject({
      action: "attach",
      runId: turn.runId,
    });
    expect(admitRun(secondProcess, candidate("req-turn-2"))).toEqual({ action: "start" });
  });
});

describe("admitRun: uniqueness backstop (partial index on running rows)", () => {
  it("a raw duplicate running row with the same key is refused by the index", () => {
    const file = journalFile();
    const store = new ChatRunStore(file);
    admitRun(store, candidate("req-turn-1"));
    const db = new DatabaseSync(file);
    expect(() =>
      db
        .prepare(
          `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status, text, created_at, updated_at, client_request_id)
           VALUES ('run_raw_dup', 'trace-raw', ?, ?, ?, 'running', '', 1, 1, 'req-turn-1')`,
        )
        .run(conversationId, owner.tenantId, owner.userId),
    ).toThrow(/UNIQUE constraint failed/);
    db.close();
    expect(records(store)).toHaveLength(1);
  });

  it("the index tolerates the resume shape: an interrupted row and a running row sharing one key", () => {
    const file = journalFile();
    const store = new ChatRunStore(file);
    const turn = candidate("req-turn-1");
    admitRun(store, turn);
    const db = new DatabaseSync(file);
    db.prepare("UPDATE chat_runs SET status = 'interrupted', finished_at = ? WHERE run_id = ?").run(
      Date.now(),
      turn.runId,
    );
    expect(() =>
      db
        .prepare(
          `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status, text, created_at, updated_at, client_request_id)
           VALUES ('run_raw_resumed', ?, ?, ?, ?, 'running', '', 2, 2, 'req-turn-1')`,
        )
        .run(turn.traceId, conversationId, owner.tenantId, owner.userId),
    ).not.toThrow();
    db.close();
  });

  it("two ChatRunStore instances over one journal see each other's admissions", () => {
    const file = journalFile();
    const a = new ChatRunStore(file);
    const b = new ChatRunStore(file);
    const turn = candidate("req-turn-1");
    expect(admitRun(a, turn)).toEqual({ action: "start" });
    expect(admitRun(b, candidate("req-turn-1"))).toEqual({
      action: "attach",
      runId: turn.runId,
      traceId: turn.traceId,
    });
    expect(admitRun(b, candidate("req-turn-2"))).toMatchObject({
      action: "conflict",
      runId: turn.runId,
    });
    a.finish(turn.runId, "completed");
    expect(admitRun(b, candidate("req-turn-2"))).toEqual({ action: "start" });
  });
});

describe("admitRun: permission-dispatch records are untouched by admission (spec §5.10)", () => {
  it("a dispatch note written directly to the store during an active run neither trips the guard nor masks it", () => {
    const store = new ChatRunStore(journalFile());
    const turn = candidate("req-turn-1");
    admitRun(store, turn);
    // The dispatcher's note path (permission-resumption): a direct
    // store record, no client request id, started and finished
    // synchronously outside route admission.
    store.start({
      runId: "perm_dispatch_req-1",
      traceId: "perm_dispatch_req-1",
      conversationId,
      ...owner,
    });
    store.appendText("perm_dispatch_req-1", "Approved command finished.");
    store.finish("perm_dispatch_req-1", "completed");
    // Admission still sees exactly the real active run.
    expect(admitRun(store, candidate("req-turn-2"))).toEqual({
      action: "conflict",
      runId: turn.runId,
      traceId: turn.traceId,
      startedAt: records(store).find((r) => r.runId === turn.runId)?.createdAt,
    });
    expect(records(store)).toHaveLength(2);
  });
});
