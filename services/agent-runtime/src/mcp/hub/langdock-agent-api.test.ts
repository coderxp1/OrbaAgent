import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HubError, type HttpPost } from "./http.js";
import {
  LANGDOCK_AGENT_API_ENDPOINT,
  createLangdockAgentApiClient,
  readLangdockApiKeyFile,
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
  const sent = JSON.parse(body) as Record<string, unknown>;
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
