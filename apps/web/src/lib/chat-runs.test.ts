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
