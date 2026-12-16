import type { ChatCompletionRequest, NormalizedEvent } from "@orbaagent/shared";
import { describe, expect, it, vi } from "vitest";
import { runDelegatedPlan } from "./delegatedPlan.js";
import { openDelegationJournal } from "./delegationJournal.js";

const parent: ChatCompletionRequest = {
  modelId: "openai/gpt-oss-120b",
  messages: [],
  stream: true,
  trace: {
    traceId: "parent",
    tenantId: "tenant",
    userId: "user",
    conversationId: "chat",
    agentRunId: "job",
    githubToken: "unused",
  },
};
const tasks = [
  { id: "ui", objective: "Design a view", dependencies: [] },
  { id: "api", objective: "Design an API", dependencies: [] },
  { id: "review", objective: "Review the proposals", dependencies: ["ui", "api"] },
];

describe("delegated planning", () => {
  it("reuses settled work after interruption and quarantines ambiguous dispatches", async () => {
    const records = new Map<string, unknown>();
    const store = {
      get: <T>(namespace: string, id: string) => records.get(JSON.stringify([namespace, id])) as T | undefined,
      put: (namespace: string, id: string, value: unknown) => records.set(JSON.stringify([namespace, id]), value),
      transaction: <T>(operation: () => T) => operation(),
    };
    const scope = { tenantId: "tenant", userId: "owner", runId: "test" };
    const plan = [tasks[0], { ...tasks[2], dependencies: ["ui"] }];
    const journal = openDelegationJournal(store, scope, plan);
    journal.claim("ui");
    journal.settle("ui", { proposal: "Approved task proposal" });
    const propose = vi.fn(async () => { throw new Error("remote timeout"); });
    const gateway = { streamChat: vi.fn() };
    await expect(runDelegatedPlan(gateway, parent, plan, new AbortController().signal, {
      ...openDelegationJournal(store, scope, plan), propose,
    })).rejects.toThrow("remote timeout");
    expect(propose).toHaveBeenCalledTimes(1);
    await expect(runDelegatedPlan(gateway, parent, plan, new AbortController().signal, {
      ...openDelegationJournal(store, scope, plan), propose,
    })).rejects.toThrow("requires reconciliation");
    expect(propose).toHaveBeenCalledTimes(1);
    expect(gateway.streamChat).not.toHaveBeenCalled();
    journal.reconcileDiscarded("review", "provider-run-verified");
    expect(() => journal.claim("review")).toThrow("requires reconciliation");
    expect(() => journal.settle("review", { proposal: "late proposal" })).toThrow("no open claim");
    const changed = [{ id: "unrelated", objective: "Changed plan", dependencies: [] }];
    expect(() => openDelegationJournal(store, scope, changed).claim("unrelated")).toThrow("plan changed");
  });
  it("runs independent sessions concurrently and passes their proposals to the dependent session", async () => {
    let release!: () => void;
    const parallel = new Promise<void>((resolve) => {
      release = resolve;
    });
    const streamChat = vi.fn(async function* (
      request: ChatCompletionRequest,
    ): AsyncGenerator<NormalizedEvent> {
      if (streamChat.mock.calls.length < 3) {
        if (streamChat.mock.calls.length === 2) release();
        await parallel;
      } else {
        expect(request.messages[0].content).toContain("proposal");
      }
      yield { type: "text_delta", textDelta: "proposal", traceId: request.trace.traceId };
      yield { type: "done", traceId: request.trace.traceId };
    });
    const result = await runDelegatedPlan(
      { streamChat },
      parent,
      tasks,
      new AbortController().signal,
    );
    expect([...result.keys()]).toEqual(["ui", "api", "review"]);
    const requests = streamChat.mock.calls.map(([request]) => request);
    expect(new Set(requests.map((request) => request.trace.traceId)).size).toBe(3);
    for (const request of requests) {
      expect(request.trace.agentRunId).toBe("job");
      expect(request.trace.githubToken).toBeUndefined();
      expect(request.tools).toBeUndefined();
    }
  });

  it("rejects a cycle before invoking inference", async () => {
    const streamChat = vi.fn();
    await expect(
      runDelegatedPlan(
        { streamChat },
        parent,
        [
          { id: "a", objective: "A", dependencies: ["b"] },
          { id: "b", objective: "B", dependencies: ["a"] },
        ],
        new AbortController().signal,
      ),
    ).rejects.toThrow("cycle");
    expect(streamChat).not.toHaveBeenCalled();
  });

  it("never starts dependents after a failed stream or cancellation", async () => {
    const streamChat = vi.fn(async function* (): AsyncGenerator<NormalizedEvent> {
      yield { type: "text_delta", textDelta: "partial", traceId: "trace" };
    });
    const plan = [tasks[0], { ...tasks[2], dependencies: ["ui"] }];
    await expect(
      runDelegatedPlan({ streamChat }, parent, plan, new AbortController().signal),
    ).rejects.toThrow("no proposal");
    await expect(
      runDelegatedPlan({ streamChat }, parent, plan, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(streamChat).toHaveBeenCalledTimes(1);
  });
});
