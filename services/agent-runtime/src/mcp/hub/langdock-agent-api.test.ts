import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HubError, type HttpPost } from "./http.js";
import {
  LANGDOCK_AGENT_API_ENDPOINT,
  createLangdockAgentApiClient,
  readLangdockApiKeyFile,
  toolResultText,
} from "./langdock-agent-api.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function keyFile(mode: number, contents = "ldsk-test-key-0123456789"): string {
  const root = mkdtempSync(join(tmpdir(), "orba-langdock-key-"));
  roots.push(root);
  const path = join(root, "key");
  writeFileSync(path, contents + "\n");
  chmodSync(path, mode);
  return path;
}

it("reads a mode-0400 owner key file and rejects anything weaker", async () => {
  await expect(readLangdockApiKeyFile(keyFile(0o400))).resolves.toBe("ldsk-test-key-0123456789");
  await expect(readLangdockApiKeyFile(keyFile(0o644))).rejects.toThrow("LANGDOCK_API_KEY_UNSAFE");
  await expect(readLangdockApiKeyFile(keyFile(0o400, "short"))).rejects.toThrow("LANGDOCK_API_KEY_UNSAFE");
  await expect(readLangdockApiKeyFile("relative/key")).rejects.toThrow("LANGDOCK_API_KEY_UNAVAILABLE");
  await expect(readLangdockApiKeyFile(undefined)).rejects.toThrow("LANGDOCK_API_KEY_UNAVAILABLE");
});

const delivery = { summary: "Done", files: [], assets: [], notes: "" };

function clientWith(post: HttpPost) {
  return createLangdockAgentApiClient({ authorization: async () => "Bearer ldsk-test-key-0123456789", post });
}

/** The wire shape the client posts for a structured `run` call. */
interface SentAgentApiPayload {
  agentId: string;
  maxSteps: number;
  output: { type: string; schema: unknown };
  messages: Array<{
    id: string;
    role: string;
    parts: Array<{ type: string; text: string }>;
  }>;
}

it("posts agentId, a UIMessage brief and the structured output schema, and parses an OpenAI-style reply", async () => {
  const post = vi.fn<HttpPost>(async () => ({
    status: 200,
    headers: {},
    body: { choices: [{ message: { content: JSON.stringify(delivery) } }] },
  }));
  const client = clientWith(post);
  const value = await client.run({ agentId: "agent-1", brief: "Build it", outputSchema: { type: "object" }, maxSteps: 5 });
  expect(value).toEqual(delivery);
  const [url, headers, body] = post.mock.calls[0]!;
  expect(url).toBe(LANGDOCK_AGENT_API_ENDPOINT);
  expect(headers.Authorization).toBe("Bearer ldsk-test-key-0123456789");
  const sent = JSON.parse(body) as SentAgentApiPayload;
  expect(sent.agentId).toBe("agent-1");
  expect(sent.maxSteps).toBe(5);
  expect(sent.output).toEqual({ type: "object", schema: { type: "object" } });
  expect(sent.messages).toHaveLength(1);
  expect(sent.messages[0].role).toBe("user");
  expect(typeof sent.messages[0].id).toBe("string");
  expect(sent.messages[0].id.length).toBeGreaterThan(0);
  expect(sent.messages[0].parts).toEqual([{ type: "text", text: "Build it" }]);
});

it("accepts a direct delivery object and an output field", async () => {
  const direct = clientWith(async () => ({ status: 200, headers: {}, body: delivery }));
  await expect(direct.run({ agentId: "a", brief: "b", outputSchema: {} })).resolves.toEqual(delivery);
  const wrapped = clientWith(async () => ({ status: 200, headers: {}, body: { output: delivery } }));
  await expect(wrapped.run({ agentId: "a", brief: "b", outputSchema: {} })).resolves.toEqual(delivery);
});

it("extracts the structured value from the documented messages-array response", async () => {
  const viaMessages = clientWith(async () => ({
    status: 200,
    headers: {},
    body: { messages: [{ id: "m1", role: "assistant", content: JSON.stringify(delivery) }] },
  }));
  await expect(viaMessages.run({ agentId: "a", brief: "b", outputSchema: {} })).resolves.toEqual(delivery);
});

it("rejects unparseable replies and out-of-range maxSteps without leaking key material", async () => {
  const garbage = clientWith(async () => ({ status: 200, headers: {}, body: { choices: [{ message: { content: "not json" } }] } }));
  await expect(garbage.run({ agentId: "a", brief: "b", outputSchema: {} }))
    .rejects.toThrow("LANGDOCK_SPECIALIST_INVALID_RESULT");
  const post = vi.fn<HttpPost>(async () => ({ status: 200, headers: {}, body: delivery }));
  await expect(clientWith(post).run({ agentId: "a", brief: "b", outputSchema: {}, maxSteps: 21 }))
    .rejects.toThrow("INVALID_SPECIALIST_REQUEST");
  expect(post).not.toHaveBeenCalled();
});

it("maps transport auth failures to a code-only error", async () => {
  const client = clientWith(async () => { throw new HubError("HTTP_401"); });
  const error = await client.run({ agentId: "a", brief: "b", outputSchema: {} }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HubError);
  expect((error as HubError).code).toBe("LANGDOCK_AGENT_API_UNAUTHORIZED");
  expect((error as Error).message).not.toContain("ldsk-test-key");
});

it("streams when a streamPost is wired: reassembles text deltas and structured output", async () => {
  const seen: { url?: string; body?: string } = {};
  const streamPost = vi.fn(async (url: string, _headers: Record<string, string>, body: string,
    onChunk: (chunk: unknown) => void) => {
    seen.url = url; seen.body = body;
    onChunk({ type: "start" });
    onChunk({ type: "text-delta", delta: JSON.stringify(delivery).slice(0, 20) });
    onChunk({ type: "text-delta", delta: JSON.stringify(delivery).slice(20) });
    onChunk({ type: "finish", output: delivery });
    return { status: 200 };
  });
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer <redacted>",
    streamPost: streamPost as never,
  });
  const value = await client.run({ agentId: "agent-1", brief: "Build it", outputSchema: { type: "object" } });
  expect(value).toEqual(delivery);
  expect(seen.url).toBe(LANGDOCK_AGENT_API_ENDPOINT);
  const sent = JSON.parse(seen.body!);
  expect(sent.stream).toBe(true);
  expect(sent.imageResponseFormat).toBe("url");
});

it("streams: falls back to the accumulated assistant text when no output chunk arrives", async () => {
  const streamPost = vi.fn(async (_url: string, _headers: Record<string, string>, _body: string,
    onChunk: (chunk: unknown) => void) => {
    onChunk({ type: "text-delta", textDelta: JSON.stringify(delivery) });
    return { status: 200 };
  });
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer <redacted>",
    streamPost: streamPost as never,
  });
  await expect(client.run({ agentId: "agent-1", brief: "Build it", outputSchema: { type: "object" } }))
    .resolves.toEqual(delivery);
});

it("runText: separates working narration from the final answer at the last tool step", async () => {
  const streamPost = vi.fn(async (_url: string, _headers: Record<string, string>, _body: string,
    onChunk: (chunk: unknown) => void) => {
    onChunk({ type: "text-delta", delta: "Checking the workspace first." });
    onChunk({ type: "tool-input-start", toolCallId: "call-1", toolName: "project_run_command" });
    onChunk({ type: "tool-output-available", toolCallId: "call-1", output: { content: [{ type: "text", text: "uid=0(root)" }] } });
    onChunk({ type: "text-delta", delta: "Yes. The shell runs as root (`uid=0(root)`)." });
    onChunk({ type: "finish", finishReason: "stop" });
    return { status: 200 };
  });
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer test-token-1234567890",
    post: vi.fn(async () => ({ status: 200, headers: {}, body: {} })) as never,
    streamPost: streamPost as never,
  });
  const result = await client.runText({ agentId: "agent-1", messages: [{ role: "user", text: "do you have root?" }], maxSteps: 4 });
  expect(result.narration).toBe("Checking the workspace first.");
  expect(result.text.slice((result.narration ?? "").length)).toBe("Yes. The shell runs as root (`uid=0(root)`).");
  expect(result.finishReason).toBe("stop");
});

it("runText: a tools-only run (no prose) is a result, not an empty error", async () => {
  const streamPost = vi.fn(async (_url: string, _headers: Record<string, string>, _body: string,
    onChunk: (chunk: unknown) => void) => {
    onChunk({ type: "tool-input-start", toolCallId: "call-9", toolName: "project_run_command" });
    onChunk({ type: "tool-input-available", toolCallId: "call-9", input: { argv: ["make"] } });
    onChunk({ type: "tool-output-available", toolCallId: "call-9", output: { content: [{ type: "text", text: "ok" }] } });
    onChunk({ type: "finish", finishReason: "tool-calls" });
    return { status: 200 };
  });
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer " + "a".repeat(24),
    post: vi.fn(async () => ({ status: 200, headers: {}, body: {} })) as never,
    streamPost: streamPost as never,
  });
  const result = await client.runText({
    agentId: "agent-1", messages: [{ role: "user", text: "build it" }], maxSteps: 4,
  });
  expect(result.text).toBe("");
  expect(result.toolCalls).toHaveLength(1);
  expect(result.finishReason).toBe("tool-calls");
});

it("runText: reports live tool activity with sanitized arguments", async () => {
  const streamPost = vi.fn(async (_url: string, _headers: Record<string, string>, _body: string,
    onChunk: (chunk: unknown) => void) => {
    onChunk({ type: "reasoning-start", id: "r-1" });
    onChunk({ type: "reasoning-delta", id: "r-1", delta: "private chain of thought" });
    onChunk({ type: "reasoning-start", id: "r-2" });
    onChunk({ type: "tool-input-start", toolCallId: "call-1", toolName: "project_run_command" });
    onChunk({ type: "tool-input-available", toolCallId: "call-1", input: { conversation_id: "session_1796700000000", run_token: "tok-secret-value", argv: ["id"] } });
    onChunk({ type: "tool-output-available", toolCallId: "call-1", output: { content: [{ type: "text", text: "uid=0(root)" }] } });
    onChunk({ type: "text-delta", delta: "Yes, root." });
    onChunk({ type: "finish", finishReason: "stop" });
    return { status: 200 };
  });
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer " + "a".repeat(24),
    post: vi.fn(async () => ({ status: 200, headers: {}, body: {} })) as never,
    streamPost: streamPost as never,
  });
  const calls: unknown[] = [];
  const results: unknown[] = [];
  let reasoningEvents = 0;
  const result = await client.runText({
    agentId: "agent-1", messages: [{ role: "user", text: "do you have root?" }], maxSteps: 4,
    onToolCall: (call) => calls.push(call),
    onToolResult: (entry) => results.push(entry),
    onReasoning: () => { reasoningEvents += 1; },
  });
  expect(reasoningEvents).toBe(1);
  expect(calls).toEqual([{
    id: "call-1", name: "project_run_command",
    arguments: { conversation_id: "session_1796700000000", argv: ["id"] },
  }]);
  expect(JSON.stringify(calls)).not.toContain("tok-secret-value");
  expect(results).toEqual([{ toolCallId: "call-1", success: true }]);
  expect(result.toolCalls).toEqual(calls);
});

it("runText: extracts agent-generated images from the image tool's output chunk", async () => {
  const streamPost = vi.fn(async (_url: string, _headers: Record<string, string>, _body: string,
    onChunk: (chunk: unknown) => void) => {
    onChunk({ type: "text-delta", delta: "Here is your image." });
    onChunk({
      type: "tool-output-available", toolCallId: "call-1",
      output: {
        input: "prompt",
        output: [{ text: "done" }],
        images: [{ url: "https://cdn.example.test/bike.png?sig=abc", name: "bike.png", mimeType: "image/png", imageBlurHash: "xyz", model: {} }],
      },
    });
    onChunk({ type: "finish", finishReason: "stop" });
    return { status: 200 };
  });
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer ldsk-test-key-0123456789",
    post: vi.fn(async () => ({ status: 200, headers: {}, body: {} })) as never,
    streamPost: streamPost as never,
  });
  const result = await client.runText({ agentId: "agent-1", messages: [{ role: "user", text: "draw a bike" }], maxSteps: 4 });
  expect(result.text).toBe("Here is your image.");
  expect(result.images).toEqual([{ url: "https://cdn.example.test/bike.png?sig=abc", name: "bike.png", mimeType: "image/png" }]);
});

it("streams: an empty stream is an invalid result, not a silent success", async () => {
  const streamPost = vi.fn(async () => ({ status: 200 }));
  const client = createLangdockAgentApiClient({
    authorization: async () => "Bearer <redacted>",
    streamPost: streamPost as never,
  });
  await expect(client.run({ agentId: "agent-1", brief: "Build it", outputSchema: { type: "object" } }))
    .rejects.toThrow("LANGDOCK_SPECIALIST_INVALID_RESULT");
});

it("toolResultText: extracts bounded text from the provider output shapes", () => {
  expect(toolResultText("plain result")).toBe("plain result");
  expect(toolResultText({ content: [{ type: "text", text: '{"status":"completed"}' }] })).toBe('{"status":"completed"}');
  expect(toolResultText({ stdout: "file.png\n", stderr: "" })).toBe("file.png\n");
  expect(toolResultText({ stdout: "ok", stderr: "warn" })).toBe("ok\nstderr: warn");
  expect(toolResultText({ text: "delegated summary" })).toBe("delegated summary");
  expect(
    toolResultText({ images: [{ url: "https://signed.example/x?sig=secret", name: "hero.png" }] }),
  ).toBe("Generated 1 image(s): hero.png");
  expect(toolResultText({ images: [{ url: "https://signed.example/x?sig=secret", name: "hero.png" }] })).not.toContain("sig=");
  expect(toolResultText("x".repeat(2000))).toHaveLength(1512);
  expect(toolResultText(42)).toBe("");
  expect(toolResultText(null)).toBe("");
});
