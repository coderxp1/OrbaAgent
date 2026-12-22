import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportChatRunJournalStateAtStartup } from "@/lib/chat-runs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

/**
 * Run-journal degradation (security register GUARD-JOURNAL-DEGRADE,
 * verdict CHANGE; route level). The execution counter is the
 * Langdock seam, as in route.run-admission.test.ts: "the turn did
 * not execute" is a literal count of runLangdockPrimaryChat calls.
 *
 * - Journal CONFIGURED but broken: the turn fails closed with
 *   503 RUN_JOURNAL_UNAVAILABLE and nothing executes. Pre-verdict,
 *   the store constructor's failure was swallowed inside
 *   getChatRunStore(), admission was skipped, and the turn
 *   executed unguarded with no log line at all.
 * - Journal deliberately UNCONFIGURED: the turn executes
 *   unguarded (pre-guard contract, unchanged), and the state is
 *   announced at error level at startup and exposed on the
 *   workspace overview (usage.runJournal, covered in
 *   lib/chat-runs-journal-state.test.ts and the settings route).
 */
const scenario = vi.hoisted(() => ({ calls: 0 }));

vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({ agentId: "agent-test", agentName: "Test Agent" }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: { onText?: (delta: string) => void }) => {
    scenario.calls += 1;
    input.onText?.("answer-1");
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: { text: "answer-1", toolCalls: [], finishReason: "stop" },
    };
  },
}));

vi.mock("@/lib/run-delivery-pipeline", () => ({
  captureRunDeliveryBaseline: () => ({}),
  runPostStreamDelivery: async (args: { agent: unknown; result: unknown }) => ({
    agent: args.agent,
    result: args.result,
  }),
}));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const conversation = "session_1700000000099";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-journal-degrade-"));
  scenario.calls = 0;
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [hash("caller-a")]: { tenantId: "a", userId: "alice" } }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function send(clientRequestId: string): Promise<Response> {
  return POST(
    new Request("https://orbaagent.dev/api/chat", {
      method: "POST",
      headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Write a haiku about rain" }],
        trace: { conversationId: conversation, traceId: clientRequestId },
      }),
    }),
  );
}

describe("chat route run-journal degradation (GUARD-JOURNAL-DEGRADE)", () => {
  it("configured but broken journal: 503 RUN_JOURNAL_UNAVAILABLE, error logged with the turn's trace id, nothing executes", async () => {
    // The journal file points at a directory: the store cannot
    // construct, exactly like a disk-full / corrupt journal.
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", root);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await send("req-key-0001");
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("RUN_JOURNAL_UNAVAILABLE");
    expect(typeof body.traceId).toBe("string");
    expect(scenario.calls).toBe(0);

    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("run journal unavailable");
    expect(logged).toContain(String(body.traceId));
  });

  it("deliberately unconfigured journal: the turn executes unguarded, and startup announces the state at error level", async () => {
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", "");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", "");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // The startup/health signal: instrumentation calls this once
    // at boot; the unconfigured state must be loud, not silent.
    expect(reportChatRunJournalStateAtStartup()).toBe("unconfigured");
    expect(errorSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "NOT CONFIGURED",
    );

    const res = await send("req-key-0001");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("[DONE]");
    expect(scenario.calls).toBe(1);
  });
});
