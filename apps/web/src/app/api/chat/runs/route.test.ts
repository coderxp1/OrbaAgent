import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import { getChatRunStore, registerRunController, unregisterRunController } from "@/lib/chat-runs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: () => null,
  resolveRequestIdentity: vi.fn(),
}));

/**
 * Security register Entry 20 (RUN-CANCEL-UNSCOPED): the cancel
 * endpoint's traceId branch resolves the run through the journal
 * scoped to the caller, but the runId branch used to take the
 * client-supplied id straight to the live registry — any
 * authenticated caller who learned another tenant's runId could
 * abort that tenant's in-flight run (and have the victim's journal
 * row marked "cancelled"). These tests drive the real route
 * handler, the real journal and the real run registry.
 */

function accountFor(tenantId: string, userId: string) {
  return {
    authenticated: true,
    source: "supabase",
    tenantId,
    userId,
    role: "user",
  } as const;
}

const tenantA = accountFor("tenant-a", "user-a");
const tenantB = accountFor("tenant-b", "user-b");
const conversationId = "session_1797369223246";

let dir: string;
let previousDb: string | undefined;
const liveControllers: string[] = [];

function asCaller(account: typeof tenantA | typeof tenantB): void {
  vi.mocked(resolveRequestIdentity).mockResolvedValue({ identity: account, mode: "required" });
}

/** Journal a run for its owner and register its live controller,
 *  exactly as the chat route does at run start. */
function startLiveRun(
  owner: typeof tenantA | typeof tenantB,
  runId: string,
  traceId: string,
): AbortController {
  const store = getChatRunStore();
  if (!store) throw new Error("chat run store unavailable in test");
  store.start({
    runId,
    traceId,
    conversationId,
    tenantId: owner.tenantId,
    userId: owner.userId,
  });
  const controller = new AbortController();
  registerRunController(runId, controller);
  liveControllers.push(runId);
  return controller;
}

function journalStatus(runId: string): string | undefined {
  const store = getChatRunStore();
  if (!store) throw new Error("chat run store unavailable in test");
  return store
    .listForConversation(conversationId, "tenant-a", "user-a")
    .concat(store.listForConversation(conversationId, "tenant-b", "user-b"))
    .find((run) => run.runId === runId)?.status;
}

function cancelRequest(body: Record<string, unknown>): Request {
  return new Request("https://example.test/api/chat/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-runs-route-"));
  previousDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "runs.sqlite");
});

afterEach(() => {
  for (const runId of liveControllers.splice(0)) unregisterRunController(runId);
});

afterAll(() => {
  if (previousDb === undefined) Reflect.deleteProperty(process.env, "ORBA_CHAT_RUNS_DB_FILE");
  else process.env.ORBA_CHAT_RUNS_DB_FILE = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/chat/runs — Entry 20 cross-tenant cancel", () => {
  it("does not let tenant B abort tenant A's live run by runId", async () => {
    const controller = startLiveRun(tenantA, "run_victim_live", "trace-victim");
    asCaller(tenantB);
    const res = await POST(cancelRequest({ runId: "run_victim_live" }));
    const body = (await res.json()) as { cancelled?: boolean };
    expect(body.cancelled).not.toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect(journalStatus("run_victim_live")).toBe("running");
  });

  it("does not let tenant B mark tenant A's run cancelled via a runId whose controller is gone", async () => {
    const store = getChatRunStore();
    if (!store) throw new Error("chat run store unavailable in test");
    store.start({
      runId: "run_victim_finished",
      traceId: "trace-victim-finished",
      conversationId,
      tenantId: tenantA.tenantId,
      userId: tenantA.userId,
    });
    store.finish("run_victim_finished", "completed");
    asCaller(tenantB);
    const res = await POST(cancelRequest({ runId: "run_victim_finished" }));
    const body = (await res.json()) as { cancelled?: boolean };
    expect(body.cancelled).not.toBe(true);
    expect(journalStatus("run_victim_finished")).toBe("completed");
  });

  it("still lets the owner cancel their own live run by runId", async () => {
    const controller = startLiveRun(tenantA, "run_own_live", "trace-own");
    asCaller(tenantA);
    const res = await POST(cancelRequest({ runId: "run_own_live" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; cancelled: boolean };
    expect(body).toEqual({ runId: "run_own_live", cancelled: true, delegationsCancelled: 0 });
    expect(controller.signal.aborted).toBe(true);
    expect(journalStatus("run_own_live")).toBe("cancelled");
  });

  it("keeps the pre-fix response for the owner's already-finished runId", async () => {
    const store = getChatRunStore();
    if (!store) throw new Error("chat run store unavailable in test");
    store.start({
      runId: "run_own_finished",
      traceId: "trace-own-finished",
      conversationId,
      tenantId: tenantA.tenantId,
      userId: tenantA.userId,
    });
    store.finish("run_own_finished", "completed");
    asCaller(tenantA);
    const res = await POST(cancelRequest({ runId: "run_own_finished" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; cancelled: boolean };
    expect(body).toEqual({ runId: "run_own_finished", cancelled: false, delegationsCancelled: 0 });
    expect(journalStatus("run_own_finished")).toBe("completed");
  });

  it("keeps the pre-fix response for an unknown runId", async () => {
    asCaller(tenantA);
    const res = await POST(cancelRequest({ runId: "run_never_existed" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; cancelled: boolean };
    expect(body).toEqual({ runId: "run_never_existed", cancelled: false, delegationsCancelled: 0 });
  });

  it("still lets the owner cancel their own live run by traceId", async () => {
    const controller = startLiveRun(tenantA, "run_own_trace", "trace-own-cancel");
    asCaller(tenantA);
    const res = await POST(cancelRequest({ traceId: "trace-own-cancel" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; cancelled: boolean };
    expect(body).toEqual({ runId: "run_own_trace", cancelled: true, delegationsCancelled: 0 });
    expect(controller.signal.aborted).toBe(true);
  });

  it("does not resolve another tenant's run by traceId", async () => {
    const controller = startLiveRun(tenantA, "run_victim_trace", "trace-victim-cancel");
    asCaller(tenantB);
    const res = await POST(cancelRequest({ traceId: "trace-victim-cancel" }));
    expect(res.status).toBe(404);
    expect(controller.signal.aborted).toBe(false);
    expect(journalStatus("run_victim_trace")).toBe("running");
  });
});
