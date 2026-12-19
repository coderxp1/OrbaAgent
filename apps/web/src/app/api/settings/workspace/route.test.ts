import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { ChatRunStore } from "@/lib/chat-runs";
import { ConversationStore } from "@/lib/conversations";
import { finishDelegation, startDelegation } from "@/lib/delegation-store";
import { GET } from "./route";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-workspace-route-"));
  dirs.push(dir);
  return dir;
}

const ownerA = { tenantId: "tenant-a", userId: "user-a" };

function seed(dir: string): void {
  const runs = new ChatRunStore(join(dir, "runs.sqlite"));
  for (const [runId, durationMs] of [
    ["run_1", 30_000],
    ["run_2", 90_000],
  ] as const) {
    runs.start({ runId, traceId: `trace-${runId}`, conversationId: "session_1", ...ownerA });
    runs.recordResult(runId, { durationMs });
    runs.finish(runId, "completed");
  }
  const conversations = new ConversationStore(join(dir, "conversations.sqlite"));
  const now = Date.now();
  conversations.upsert(ownerA, {
    id: "session_1",
    title: "One",
    messages: [],
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    titleOverride: null,
  });
  conversations.upsert(ownerA, {
    id: "session_2",
    title: "Two",
    messages: [],
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    titleOverride: null,
  });
  conversations.updateMeta(ownerA, "session_2", { archived: true });

  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(dir, "worker-state.sqlite"));
  startDelegation({
    id: "deleg_1",
    ...ownerA,
    conversationId: "session_1",
    parentRunId: "run_1",
    callerProfile: "max",
    targetProfile: "image",
    taskHash: "hash-1",
    task: "Generate a photo",
    createdAt: now,
  });
  finishDelegation("deleg_1", { status: "completed" });
}

const request = (key?: string) =>
  new Request("https://orbaagent.dev/api/settings/workspace", {
    method: "GET",
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });

beforeEach(() => {
  const dir = tempDir();
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  delete process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("one")]: { tenantId: "tenant-a", userId: "user-a" },
      [hash("two")]: { tenantId: "tenant-b", userId: "user-b" },
    }),
  );
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", join(dir, "runs.sqlite"));
  vi.stubEnv("ORBA_CONVERSATIONS_DB_FILE", join(dir, "conversations.sqlite"));
  vi.stubEnv("ORBA_UPLOAD_DIR", join(dir, "uploads"));
  seed(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/settings/workspace", () => {
  it("rejects unauthenticated callers", async () => {
    const res = await GET(request());
    expect(res.status).toBe(401);
  });

  it("serves the caller's real workspace identity and journaled usage", async () => {
    const res = await GET(request("one"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.workspace.tenantId).toBe("tenant-a");
    expect(data.workspace.personal).toBe(false);
    expect(data.members).toHaveLength(1);
    expect(data.members[0].self).toBe(true);
    expect(data.usage.conversations).toEqual({ total: 2, archived: 1 });
    expect(data.usage.runs.totalRuns).toBe(2);
    expect(data.usage.runs.completedRuns).toBe(2);
    expect(data.usage.runs.averageDurationMs).toBe(60_000);
    expect(data.usage.delegations).toEqual({ total: 1, completed: 1 });
  });

  it("never leaks another tenant's counts", async () => {
    const res = await GET(request("two"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.workspace.tenantId).toBe("tenant-b");
    expect(data.usage.conversations).toEqual({ total: 0, archived: 0 });
    expect(data.usage.runs.totalRuns).toBe(0);
    expect(data.usage.runs.averageDurationMs).toBeNull();
    expect(data.usage.delegations).toEqual({ total: 0, completed: 0 });
  });
});
