import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatRunStore } from "./chat-runs";

const dirs: string[] = [];
function journalFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-chat-runs-"));
  dirs.push(dir);
  return join(dir, "runs.sqlite");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const owner = { tenantId: "tenant-1", userId: "user-1" };
const conversationId = "session_1796828825006";

function startRun(store: ChatRunStore, runId: string, traceId = "trace-1"): void {
  store.start({ runId, traceId, conversationId, ...owner });
}

describe("ChatRunStore interruption + resume (cycle 103)", () => {
  it("marks a run left running as interrupted when a new process opens the journal", () => {
    const file = journalFile();
    const first = new ChatRunStore(file);
    startRun(first, "run_a");
    const second = new ChatRunStore(file);
    const records = second.listForConversation(conversationId, owner.tenantId, owner.userId);
    expect(records).toHaveLength(1);
    expect(records[0].status).toBe("interrupted");
    expect(records[0].resumeCount).toBe(0);
  });

  it("lists interrupted runs as resumable and claims the resume exactly once", () => {
    const file = journalFile();
    const first = new ChatRunStore(file);
    startRun(first, "run_a");
    const store = new ChatRunStore(file);
    const resumable = store.listInterruptedResumable(owner.tenantId, owner.userId, conversationId);
    expect(resumable.map((r) => r.runId)).toEqual(["run_a"]);
    expect(store.claimResume("run_a")).toBe(true);
    expect(store.claimResume("run_a")).toBe(false);
    expect(store.listInterruptedResumable(owner.tenantId, owner.userId, conversationId)).toEqual([]);
    const [record] = store.listForConversation(conversationId, owner.tenantId, owner.userId);
    expect(record.resumeCount).toBe(1);
    // Another owner's identical conversation id sees nothing.
    expect(store.listInterruptedResumable("tenant-2", "user-2", conversationId)).toEqual([]);
  });

  it("does not offer completed or failed runs for resume", () => {
    const file = journalFile();
    const store = new ChatRunStore(file);
    startRun(store, "run_done", "trace-done");
    store.finish("run_done", "completed");
    startRun(store, "run_failed", "trace-failed");
    store.finish("run_failed", "failed");
    expect(store.listInterruptedResumable(owner.tenantId, owner.userId, conversationId)).toEqual([]);
  });

  it("recordProfile writes an early trace that finalize's full trace replaces, and never clobbers a full trace", () => {
    const file = journalFile();
    const store = new ChatRunStore(file);
    startRun(store, "run_a");
    store.recordProfile("run_a", "video");
    let [record] = store.listForConversation(conversationId, owner.tenantId, owner.userId);
    expect(record.trace?.profile).toBe("video");
    expect(record.trace?.tools).toEqual([]);
    store.recordTrace("run_a", { profile: "video", tools: [{ name: "tool_search_tool", success: true }] });
    [record] = store.listForConversation(conversationId, owner.tenantId, owner.userId);
    expect(record.trace?.tools).toHaveLength(1);
    store.recordProfile("run_a", "max");
    [record] = store.listForConversation(conversationId, owner.tenantId, owner.userId);
    expect(record.trace?.profile).toBe("video");
    expect(record.trace?.tools).toHaveLength(1);
  });
});

describe("ChatRunStore usageSummary (Settings → Analytics)", () => {
  function seed(store: ChatRunStore): void {
    // Two completed runs with measured durations and profiles.
    startRun(store, "run_a");
    store.recordTrace("run_a", { profile: "max", tools: [] });
    store.recordResult("run_a", { durationMs: 60_000 });
    store.finish("run_a", "completed");
    startRun(store, "run_b");
    store.recordTrace("run_b", { profile: "image", tools: [] });
    store.recordResult("run_b", { durationMs: 120_000 });
    store.finish("run_b", "completed");
    // One failed run, one still running.
    startRun(store, "run_c");
    store.finish("run_c", "failed");
    startRun(store, "run_d");
    // Another owner's run in the same journal: never counted.
    store.start({ runId: "run_other", traceId: "trace-9", conversationId, tenantId: "tenant-2", userId: "user-2" });
    store.recordResult("run_other", { durationMs: 999_000 });
    store.finish("run_other", "completed");
  }

  it("counts only the owner's runs, with real measured averages and profile split", () => {
    const store = new ChatRunStore(journalFile());
    seed(store);
    const summary = store.usageSummary(owner.tenantId, owner.userId);
    expect(summary.totalRuns).toBe(4);
    expect(summary.completedRuns).toBe(2);
    expect(summary.unsuccessfulRuns).toBe(1);
    expect(summary.finishedRuns).toBe(3);
    expect(summary.runningRuns).toBe(1);
    expect(summary.averageDurationMs).toBe(90_000);
    expect(summary.measuredRuns).toBe(2);
    expect(summary.runsByProfile).toEqual({ max: 1, image: 1 });
    expect(summary.runsLast30Days).toBe(4);
    expect(summary.lastRunAt).not.toBeNull();
  });

  it("slides the 30-day window with the supplied clock", () => {
    const store = new ChatRunStore(journalFile());
    seed(store);
    const later = Date.now() + 31 * 24 * 60 * 60_000;
    const summary = store.usageSummary(owner.tenantId, owner.userId, later);
    expect(summary.totalRuns).toBe(4);
    expect(summary.runsLast30Days).toBe(0);
  });

  it("reports an honest empty summary for an owner with no runs", () => {
    const store = new ChatRunStore(journalFile());
    const summary = store.usageSummary("nobody", "no-one");
    expect(summary.totalRuns).toBe(0);
    expect(summary.averageDurationMs).toBeNull();
    expect(summary.measuredRuns).toBe(0);
    expect(summary.lastRunAt).toBeNull();
    expect(summary.runsByProfile).toEqual({});
  });
});

describe("ChatRunStore recentFinishedRuns (Settings → Notifications)", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("returns terminal runs newest-first with their finalize payload and trace", async () => {
    const store = new ChatRunStore(journalFile());
    startRun(store, "run_old", "trace-old");
    store.recordResult("run_old", { durationMs: 30_000, agentLabel: "Orba Max" });
    store.recordTrace("run_old", { profile: "max", tools: [] });
    store.finish("run_old", "completed");
    await tick();
    startRun(store, "run_new", "trace-new");
    store.finish("run_new", "failed");

    const records = store.recentFinishedRuns(owner.tenantId, owner.userId);
    expect(records.map((r) => r.runId)).toEqual(["run_new", "run_old"]);
    expect(records[1].result?.durationMs).toBe(30_000);
    expect(records[1].result?.agentLabel).toBe("Orba Max");
    expect(records[1].trace?.profile).toBe("max");
    expect(records.every((r) => r.finishedAt !== null)).toBe(true);
  });

  it("excludes runs still in flight and other owners' runs", async () => {
    const store = new ChatRunStore(journalFile());
    startRun(store, "run_done");
    store.finish("run_done", "completed");
    startRun(store, "run_in_flight", "trace-flight");
    store.start({
      runId: "run_other",
      traceId: "trace-other",
      conversationId,
      tenantId: "tenant-2",
      userId: "user-2",
    });
    store.finish("run_other", "completed");

    const records = store.recentFinishedRuns(owner.tenantId, owner.userId);
    expect(records.map((r) => r.runId)).toEqual(["run_done"]);
    const other = store.recentFinishedRuns("tenant-2", "user-2");
    expect(other.map((r) => r.runId)).toEqual(["run_other"]);
    await tick();
  });

  it("respects the limit", async () => {
    const store = new ChatRunStore(journalFile());
    for (const runId of ["run_1", "run_2", "run_3"]) {
      startRun(store, runId, `trace-${runId}`);
      store.finish(runId, "completed");
      await tick();
    }
    const records = store.recentFinishedRuns(owner.tenantId, owner.userId, 2);
    expect(records.map((r) => r.runId)).toEqual(["run_3", "run_2"]);
  });
});
