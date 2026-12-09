import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { ChatRunStore } from "@/lib/chat-runs";
import { GET } from "./route";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-notifications-route-"));
  dirs.push(dir);
  return dir;
}

const ownerA = { tenantId: "tenant-a", userId: "user-a" };
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function seed(dir: string): Promise<void> {
  const runs = new ChatRunStore(join(dir, "runs.sqlite"));
  runs.start({ runId: "run_1", traceId: "trace-1", conversationId: "session_1", ...ownerA });
  runs.recordResult("run_1", { durationMs: 42_000, agentLabel: "Orba Pro" });
  runs.recordTrace("run_1", { profile: "pro", tools: [] });
  runs.finish("run_1", "completed");
  await tick();
  runs.start({ runId: "run_2", traceId: "trace-2", conversationId: "session_1", ...ownerA });
  runs.finish("run_2", "failed");
  // In-flight exclusion is covered at the store level
  // (chat-runs.test.ts): a second store construction — the route's —
  // would flip a seeded "running" run to interrupted by design.
}

const request = (key?: string) =>
  new Request("https://orbaagent.dev/api/settings/notifications", {
    method: "GET",
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });

beforeEach(async () => {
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
  await seed(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/settings/notifications", () => {
  it("rejects unauthenticated callers", async () => {
    const res = await GET(request());
    expect(res.status).toBe(401);
  });

  it("serves the caller's own finished runs, newest first, with measured facts", async () => {
    const res = await GET(request("one"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.activity.map((i: { runId: string }) => i.runId)).toEqual(["run_2", "run_1"]);
    const [failed, completed] = data.activity;
    expect(failed.status).toBe("failed");
    expect(failed.durationMs).toBeNull();
    expect(completed.status).toBe("completed");
    expect(completed.durationMs).toBe(42_000);
    expect(completed.profile).toBe("pro");
    expect(completed.agentLabel).toBe("Orba Pro");
    expect(completed.conversationId).toBe("session_1");
  });

  it("never leaks another tenant's activity", async () => {
    const res = await GET(request("two"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.activity).toEqual([]);
  });

  it("reports null activity when no run journal is configured", async () => {
    delete process.env.ORBA_CHAT_RUNS_DB_FILE;
    delete process.env.ORBA_PROJECT_DB_FILE;
    const res = await GET(request("one"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.activity).toBeNull();
  });
});
