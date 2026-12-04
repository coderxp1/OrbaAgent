import type { ChatCompletionRequest, NormalizedEvent } from "@orbaagent/shared";
import { describe, expect, it, vi } from "vitest";
import { runDelegatedPlan } from "./delegatedPlan.js";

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
      yield { type: "text_delta", textDelta: "proposal" };
      yield { type: "done" };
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
      yield { type: "text_delta", textDelta: "partial" };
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
