import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./langdock-primary", () => ({
  runLangdockDelegatedTask: vi.fn(),
}));

import {
  cancelRunningDelegations,
  delegationTaskHash,
  findDelegation,
  finishDelegation,
  getDelegation,
  startDelegation,
} from "./delegation-store.js";
import { executeDelegation } from "./delegation.js";
import { runLangdockDelegatedTask } from "./langdock-primary.js";

/**
 * Workstream 02: cancellation propagation. Stopping a parent run
 * must stop its delegated children — in the journal (the durable
 * half, proven here at store level and through executeDelegation)
 * and in flight (the parent's abort signal composed into the
 * nested run, proven by the signal the Langdock seam receives).
 * A late child completion must never resurrect a cancelled
 * record, and repeating the cancel changes nothing.
 */

const mockedRun = vi.mocked(runLangdockDelegatedTask);

const SCOPE = { tenantId: "tenant-1", userId: "user-1" };
const CONVERSATION = "session_1796752253768";
const TASK = "Research the three best options and summarize them";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-deleg-cancel-"));
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(dir, "state.db"));
  mockedRun.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function seedRunning(id: string, parentRunId: string, conversationId = CONVERSATION) {
  startDelegation({
    ...SCOPE,
    id,
    conversationId,
    parentRunId,
    callerProfile: "max",
    targetProfile: "pro",
    taskHash: delegationTaskHash(TASK),
    task: TASK,
    createdAt: Date.now(),
  });
}

function lookup(parentRunId: string) {
  return findDelegation({
    conversationId: CONVERSATION,
    parentRunId,
    targetProfile: "pro",
    taskHash: delegationTaskHash(TASK),
  });
}

describe("cancelRunningDelegations (journal half)", () => {
  it("marks only the stopped run's still-running delegations cancelled", () => {
    seedRunning("deleg_a", "run_1");
    seedRunning("deleg_b", "run_2");
    seedRunning("deleg_c", "run_1");
    finishDelegation("deleg_c", { status: "completed", resultText: "done" });

    expect(
      cancelRunningDelegations({ ...SCOPE, conversationId: CONVERSATION, parentRunId: "run_1" }),
    ).toBe(1);
    expect(getDelegation("deleg_a")?.status).toBe("cancelled");
    expect(getDelegation("deleg_a")?.finishedAt).not.toBeNull();
    // Another run's delegation and an already-finished one are untouched.
    expect(getDelegation("deleg_b")?.status).toBe("running");
    expect(getDelegation("deleg_c")?.status).toBe("completed");
    expect(getDelegation("deleg_c")?.resultText).toBe("done");
  });

  it("is idempotent: a repeated cancel changes nothing", () => {
    seedRunning("deleg_a", "run_1");
    const input = { ...SCOPE, conversationId: CONVERSATION, parentRunId: "run_1" };
    expect(cancelRunningDelegations(input)).toBe(1);
    const after = getDelegation("deleg_a");
    expect(cancelRunningDelegations(input)).toBe(0);
    expect(getDelegation("deleg_a")).toEqual(after);
  });

  it("a late finish cannot resurrect a cancelled record, and finishes are exactly-once", () => {
    seedRunning("deleg_a", "run_1");
    cancelRunningDelegations({ ...SCOPE, conversationId: CONVERSATION, parentRunId: "run_1" });
    // The detached child completes late and tries to record it.
    expect(finishDelegation("deleg_a", { status: "completed", resultText: "late result" })).toBe(
      false,
    );
    const record = getDelegation("deleg_a");
    expect(record?.status).toBe("cancelled");
    expect(record?.resultText).toBeNull();

    // Exactly-once also holds without cancellation: the first
    // finish wins, a second is refused.
    seedRunning("deleg_b", "run_1");
    expect(finishDelegation("deleg_b", { status: "completed", resultText: "first" })).toBe(true);
    expect(finishDelegation("deleg_b", { status: "failed", error: "second" })).toBe(false);
    expect(getDelegation("deleg_b")?.status).toBe("completed");
    expect(getDelegation("deleg_b")?.resultText).toBe("first");
  });
});

describe("executeDelegation with the parent run's signal", () => {
  it("threads the parent signal into the nested run and reports cancelled when it aborts", async () => {
    let seenSignal: AbortSignal | undefined;
    mockedRun.mockImplementation((input) => {
      seenSignal = input.signal;
      return new Promise((_, reject) => {
        input.signal?.addEventListener(
          "abort",
          () =>
            reject(
              Object.assign(new Error("The operation was aborted"), {
                name: "AbortError",
                code: "TRANSPORT_ABORTED",
              }),
            ),
          { once: true },
        );
      });
    });
    const parent = new AbortController();
    const outcomePromise = executeDelegation({
      ...SCOPE,
      conversationId: CONVERSATION,
      parentRunId: "run_1",
      callerProfile: "max",
      profile: "pro",
      task: TASK,
      signal: parent.signal,
    });
    await vi.waitFor(() => expect(mockedRun).toHaveBeenCalled());
    // The nested run received a composed signal: not the parent's
    // own object, and not yet aborted.
    expect(seenSignal).toBeDefined();
    expect(seenSignal).not.toBe(parent.signal);
    expect(seenSignal!.aborted).toBe(false);

    parent.abort();
    const outcome = await outcomePromise;
    // The composed signal actually aborted the nested execution,
    // and the outcome + journal both say cancelled (not failed).
    expect(seenSignal!.aborted).toBe(true);
    expect(outcome.status).toBe("cancelled");
    expect(lookup("run_1")?.status).toBe("cancelled");
  });

  it("a child that completes after the journal marking stays cancelled, in outcome and record", async () => {
    let resolveRun: ((value: unknown) => void) | undefined;
    mockedRun.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve as (value: unknown) => void;
        }),
    );
    const outcomePromise = executeDelegation({
      ...SCOPE,
      conversationId: CONVERSATION,
      parentRunId: "run_1",
      callerProfile: "max",
      profile: "pro",
      task: TASK,
    });
    await vi.waitFor(() => expect(mockedRun).toHaveBeenCalled());
    // The stop path's journal half lands while the child is in
    // flight (the record the executor started is the one marked).
    expect(
      cancelRunningDelegations({ ...SCOPE, conversationId: CONVERSATION, parentRunId: "run_1" }),
    ).toBe(1);
    // The child then completes, late.
    resolveRun!({
      agent: { agentName: "Orba Pro Test" },
      result: { text: "late result", toolCalls: [] },
      childRunId: "deleg_child",
    });
    const outcome = await outcomePromise;
    expect(outcome.status).toBe("cancelled");
    const record = lookup("run_1");
    expect(record?.status).toBe("cancelled");
    expect(record?.resultText).toBeNull();
  });

  it("an uncancelled delegation still completes normally", async () => {
    mockedRun.mockResolvedValue({
      agent: { agentName: "Orba Pro Test" },
      result: { text: "the summary", toolCalls: [] },
      childRunId: "deleg_child",
    } as never);
    const outcome = await executeDelegation({
      ...SCOPE,
      conversationId: CONVERSATION,
      parentRunId: "run_9",
      callerProfile: "max",
      profile: "pro",
      task: TASK,
      signal: new AbortController().signal,
    });
    expect(outcome.status).toBe("completed");
    expect(lookup("run_9")?.status).toBe("completed");
  });
});
