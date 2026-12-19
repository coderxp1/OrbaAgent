import type { ChatCompletionRequest } from "@orbaagent/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OllamaAdapter } from "./ollama.js";
const request: ChatCompletionRequest = {
  modelId: "mistral-small3.2:24b",
  stream: true,
  messages: [{ role: "user", content: "fixture" }],
  trace: { traceId: "t", tenantId: "a", userId: "u", conversationId: "c", agentRunId: "r" },
};
const adapter = () =>
  new OllamaAdapter({
    baseUrl: "http://fixture.invalid",
    maxRetries: 0,
    timeouts: { warmupTimeoutMs: 100, firstTokenTimeoutMs: 15, requestTimeoutMs: 50 },
  });
async function collect(a = adapter()) {
  const out = [];
  for await (const e of a.streamChat(request)) out.push(e);
  return out;
}
beforeEach(() => {
  vi.stubEnv("USE_MOCK_PROVIDERS", "");
  vi.stubEnv("ALLOW_MOCK_PROVIDERS", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("Ollama real transport contracts with mocked network", () => {
  it("aborts a stalled body before first token", async () => {
    const cancel = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ cancel }))),
    );
    await expect(collect()).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });
    expect(cancel).toHaveBeenCalled();
  });
  it("enforces the overall deadline after first token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(
                  new TextEncoder().encode('data: {"choices":[{"delta":{"content":"start"}}]}\n\n'),
                );
              },
            }),
          ),
      ),
    );
    await expect(collect()).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });
  });
  it("does not double a streamed tool name", async () => {
    const body = `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call",
                function: { name: "read_file", arguments: '{"filePath":"a"}' },
              },
            ],
          },
        },
      ],
    })}\n\ndata: [DONE]\n\n`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );
    expect((await collect()).find((e) => e.type === "tool_call_start")?.toolCall?.name).toBe(
      "read_file",
    );
  });
  it("rejects truncated streams instead of silently succeeding", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')),
    );
    await expect(collect()).rejects.toMatchObject({ code: "INCOMPLETE_STREAM" });
  });
  it("never uses mocks in production even when flags are set", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("USE_MOCK_PROVIDERS", "true");
    const fetch = vi.fn(
      async () =>
        new Response(
          'data: {"choices":[{"delta":{"content":"network fixture"}}]}\n\ndata: [DONE]\n\n',
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const events = await collect();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "text_delta")?.textDelta).toBe("network fixture");
  });
});
