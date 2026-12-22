import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatRunRecord, getChatRunStore } from "@/lib/chat-runs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { POST as POST_RUNS } from "./runs/route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

/**
 * Run-concurrency guard (security program; spec
 * run-concurrency-guard-SPEC.md §5, route level). The Langdock
 * seam is the execution counter: every assertion about "executed
 * once" is a count of runLangdockPrimaryChat invocations. The
 * gate holds an execution open so overlapping POSTs are genuinely
 * concurrent with a running run, not sequential lookalikes.
 */
const scenario = vi.hoisted(() => ({
  calls: 0,
  gated: false,
  releases: [] as Array<() => void>,
}));

vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({ agentId: "agent-test", agentName: "Test Agent" }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: {
    signal?: AbortSignal;
    onText?: (delta: string) => void;
  }) => {
    scenario.calls += 1;
    const myCall = scenario.calls;
    input.onText?.(`answer-${myCall}`);
    if (scenario.gated) {
      await new Promise<void>((resolve, reject) => {
        scenario.releases.push(resolve);
        input.signal?.addEventListener("abort", () => reject(new Error("run aborted")), {
          once: true,
        });
      });
    }
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: { text: `answer-${myCall}`, toolCalls: [], finishReason: "stop" },
    };
  },
}));

// The delivery pipeline is not the subject here; the route's own
// finalize (recordResult + finish) still runs against the real
// journal.
vi.mock("@/lib/run-delivery-pipeline", () => ({
  captureRunDeliveryBaseline: () => ({}),
  runPostStreamDelivery: async (args: { agent: unknown; result: unknown }) => ({
    agent: args.agent,
    result: args.result,
  }),
}));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const conversation = "session_1700000000001";
const otherConversation = "session_1700000000002";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-run-admission-"));
  scenario.calls = 0;
  scenario.gated = false;
  scenario.releases = [];
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("caller-a")]: { tenantId: "a", userId: "alice" },
      [hash("caller-b")]: { tenantId: "b", userId: "bob" },
    }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", join(root, "runs.sqlite"));
});
afterEach(async () => {
  releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function releaseAll(): void {
  for (const release of scenario.releases.splice(0)) release();
}

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function send(key: string, clientRequestId: string, conv = conversation): Promise<Response> {
  return POST(
    new Request("https://orbaagent.dev/api/chat", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Write a haiku about rain" }],
        trace: { conversationId: conv, traceId: clientRequestId },
      }),
    }),
  );
}

function journal(conv = conversation, tenantId = "a", userId = "alice"): ChatRunRecord[] {
  const store = getChatRunStore();
  if (!store) throw new Error("chat run store not configured in test");
  return store.listForConversation(conv, tenantId, userId);
}

describe("chat route run admission (run-concurrency guard)", () => {
  it("double submit (spec §5.1/§5.2): two overlapping POSTs of one turn execute once; the second attaches to the running run's journal", async () => {
    scenario.gated = true;
    const res1 = await send("caller-a", "req-key-0001");
    expect(res1.status).toBe(200);
    await until(() => scenario.calls === 1, "first execution to start");
    expect(journal()).toHaveLength(1);
    expect(journal()[0].status).toBe("running");

    const res2 = await send("caller-a", "req-key-0001");
    expect(res2.status).toBe(200);
    const attachBody = await res2.text();
    // The attach streams the journal snapshot and does NOT close
    // with [DONE]: the run is still working, and the client's
    // journal-recovery polling owns the wait from here.
    expect(attachBody).toContain("answer-1");
    expect(attachBody).not.toContain("[DONE]");
    expect(scenario.calls).toBe(1);
    expect(journal()).toHaveLength(1);

    releaseAll();
    const body1 = await res1.text();
    expect(body1).toContain("[DONE]");
    expect(scenario.calls).toBe(1);
    const [record] = journal();
    expect(record.status).toBe("completed");
    expect(record.clientRequestId).toBe("req-key-0001");
  });

  it("retry after completion (spec §5.3): attaches and replays the recorded outcome; nothing re-executes", async () => {
    const res1 = await send("caller-a", "req-key-0001");
    expect(res1.status).toBe(200);
    await res1.text();
    expect(scenario.calls).toBe(1);
    expect(journal()[0].status).toBe("completed");

    const res2 = await send("caller-a", "req-key-0001");
    expect(res2.status).toBe(200);
    const body = await res2.text();
    expect(body).toContain("answer-1");
    expect(body).toContain("agent_activity");
    expect(body).toContain("[DONE]");
    expect(scenario.calls).toBe(1);
    expect(journal()).toHaveLength(1);
  });

  it("genuine overlap (spec §5.4): a different turn while a run is active gets 409 RUN_ALREADY_ACTIVE naming the active run", async () => {
    scenario.gated = true;
    const res1 = await send("caller-a", "req-key-0001");
    await until(() => scenario.calls === 1, "first execution to start");
    const [active] = journal();

    const res2 = await send("caller-a", "req-key-0002");
    expect(res2.status).toBe(409);
    const body = (await res2.json()) as Record<string, unknown>;
    expect(body).toEqual({
      code: "RUN_ALREADY_ACTIVE",
      runId: active.runId,
      traceId: active.traceId,
      startedAt: active.createdAt,
    });
    expect(scenario.calls).toBe(1);
    expect(journal()).toHaveLength(1);

    releaseAll();
    await res1.text();
    expect(journal()[0].status).toBe("completed");
  });

  it("new turn after a terminal state (spec §5.5) starts normally", async () => {
    const res1 = await send("caller-a", "req-key-0001");
    await res1.text();
    const res2 = await send("caller-a", "req-key-0002");
    expect(res2.status).toBe(200);
    await res2.text();
    expect(scenario.calls).toBe(2);
    expect(journal().map((r) => r.status)).toEqual(["completed", "completed"]);
  });

  it("two conversations in parallel (spec §5.9) are unaffected by each other's active runs", async () => {
    scenario.gated = true;
    const res1 = await send("caller-a", "req-key-0001", conversation);
    await until(() => scenario.calls === 1, "first execution to start");
    const res2 = await send("caller-a", "req-key-0002", otherConversation);
    expect(res2.status).toBe(200);
    await until(() => scenario.calls === 2, "second conversation execution to start");
    releaseAll();
    await res1.text();
    await res2.text();
    expect(journal(conversation)).toHaveLength(1);
    expect(journal(otherConversation)).toHaveLength(1);
    expect(journal(otherConversation)[0].status).toBe("completed");
  });

  it("the same turn key under a different tenant is a different turn (key scoping at the route)", async () => {
    scenario.gated = true;
    const res1 = await send("caller-a", "req-key-0001");
    await until(() => scenario.calls === 1, "first execution to start");
    const res2 = await send("caller-b", "req-key-0001");
    expect(res2.status).toBe(200);
    await until(() => scenario.calls === 2, "second tenant execution to start");
    releaseAll();
    await res1.text();
    await res2.text();
    expect(journal(conversation, "a", "alice")).toHaveLength(1);
    expect(journal(conversation, "b", "bob")).toHaveLength(1);
  });

  it("cancel then immediate new turn (spec §5.8): the new turn starts; the cancelled run never executes further", async () => {
    scenario.gated = true;
    const res1 = await send("caller-a", "req-key-0001");
    await until(() => scenario.calls === 1, "first execution to start");
    const [active] = journal();

    const cancelRes = await POST_RUNS(
      new Request("https://orbaagent.dev/api/chat/runs", {
        method: "POST",
        headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
        body: JSON.stringify({ traceId: active.traceId }),
      }),
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({ runId: active.runId, cancelled: true });
    await res1.text();
    expect(journal()[0].status).toBe("cancelled");

    scenario.gated = false;
    const res2 = await send("caller-a", "req-key-0002");
    expect(res2.status).toBe(200);
    await res2.text();
    expect(scenario.calls).toBe(2);
    const all = journal();
    expect(all).toHaveLength(2);
    expect(all[0].status).toBe("cancelled");
    expect(all[0].result).toBeUndefined();
    expect(all[1].status).toBe("completed");
  });
});
