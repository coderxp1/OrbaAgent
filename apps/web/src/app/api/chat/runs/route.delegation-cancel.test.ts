import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { getChatRunStore, registerRunController, unregisterRunController } from "@/lib/chat-runs";
import { delegationTaskHash, getDelegation, startDelegation } from "@/lib/delegation-store";
import { POST } from "./route";

/**
 * Workstream 02: POST /api/chat/runs is the one place a run is
 * stopped on request, and the stop must propagate to the run's
 * delegated children — the parent's controller aborts (the
 * in-flight half) and the children's journal records are marked
 * cancelled (the durable half). Repeating the stop is a no-op.
 */

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-runs-route-"));
  dirs.push(dir);
  return dir;
}

const owner = { tenantId: "tenant-a", userId: "user-a" };
const CONVERSATION = "session_1796752253768";
const TASK = "Delegate this research subtask please";

let controller: AbortController;

function request(runId: string, key = "one") {
  return new Request("https://orbaagent.dev/api/chat/runs", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ runId }),
  });
}

beforeEach(() => {
  const dir = tempDir();
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  Reflect.deleteProperty(process.env, "ORBA_PRIVATE_STAGE_USER_ID");
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("one")]: { ...owner },
      [hash("two")]: { tenantId: "tenant-b", userId: "user-b" },
    }),
  );
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", join(dir, "runs.sqlite"));
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(dir, "worker-state.sqlite"));

  const store = getChatRunStore();
  expect(store).toBeDefined();
  store!.start({
    runId: "run_1",
    traceId: "trace-run-1",
    conversationId: CONVERSATION,
    ...owner,
  });
  controller = new AbortController();
  registerRunController("run_1", controller);
  startDelegation({
    id: "deleg_1",
    ...owner,
    conversationId: CONVERSATION,
    parentRunId: "run_1",
    callerProfile: "max",
    targetProfile: "pro",
    taskHash: delegationTaskHash(TASK),
    task: TASK,
    createdAt: Date.now(),
  });
});

afterEach(() => {
  unregisterRunController("run_1");
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/chat/runs (cancel)", () => {
  it("stops the parent and marks its running delegations cancelled", async () => {
    const res = await POST(request("run_1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({ runId: "run_1", cancelled: true, delegationsCancelled: 1 });
    // In-flight half: the parent's controller aborted.
    expect(controller.signal.aborted).toBe(true);
    // Durable half: the run and its delegation are journaled cancelled.
    expect(getChatRunStore()!.getByRunId("run_1")?.status).toBe("cancelled");
    expect(getDelegation("deleg_1")?.status).toBe("cancelled");
  });

  it("a repeated cancel is idempotent for the delegation journal", async () => {
    await POST(request("run_1"));
    const res = await POST(request("run_1"));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.delegationsCancelled).toBe(0);
    expect(getDelegation("deleg_1")?.status).toBe("cancelled");
  });

  it("another tenant's stop request cannot cancel this run's delegations", async () => {
    // Integration adaptation (candidate 1): security register Entry 20
    // landed on the candidate lineage after this branch was cut — a
    // runId owned by another tenant is "not found" (404) for the
    // caller, so the stop never reaches the delegation journal. The
    // original branch expectation (200 with delegationsCancelled 0)
    // described the pre-Entry-20 response; the security property this
    // test pins — the other tenant's delegations are NOT cancelled —
    // is unchanged and is now enforced earlier.
    const res = await POST(request("run_1", "two"));
    expect(res.status).toBe(404);
    expect(controller.signal.aborted).toBe(false);
    expect(getDelegation("deleg_1")?.status).toBe("running");
  });
});
