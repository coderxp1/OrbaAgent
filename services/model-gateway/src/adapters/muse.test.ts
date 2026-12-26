import { ChatCompletionRequestSchema } from "@orbaagent/shared";
import { expect, it } from "vitest";
import { MuseAdapter } from "./muse.js";

const request = ChatCompletionRequestSchema.parse({
  trace: { traceId: "test", githubToken: "fixture-token" },
  messages: [{ role: "user", content: "List files" }],
  tools: [{ name: "project_list_files", description: "List", parameters: { type: "object" } }],
});
const call = { kind: "call", call: { id: "c1", name: "project_list_files", arguments: {} } };
const end = {
  kind: "end",
  reason: "tool_calls",
  usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
};
function fixture(...frames: unknown[]) {
  return new MuseAdapter(async function* () {
    yield* frames;
  });
}
it("defaults to disabled", async () => {
  await expect(new MuseAdapter().chat(request)).rejects.toThrow("disabled");
});
it("round-trips an authorized tool result without passing trace credentials", async () => {
  const first = await fixture(call, end).chat(request);
  expect(first.toolCalls).toEqual([call.call]);
  const next = new MuseAdapter(async function* (input) {
    expect(JSON.stringify(input)).not.toContain("fixture-token");
    expect(input.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "c1", content: "[]" });
    yield { kind: "text", delta: "Empty" };
    yield { ...end, reason: "stop" };
  });
  const result = await next.chat({
    ...request,
    messages: [
      ...request.messages,
      { role: "assistant", content: "", toolCalls: first.toolCalls },
      { role: "tool", toolCallId: "c1", content: "[]" },
    ],
  });
  expect(result).toMatchObject({ text: "Empty", finishReason: "stop", usage: end.usage });
});
it.each([
  [call],
  [call, call, end],
  [call, { ...end, reason: "stop" }],
  [call, end, call],
  [{ kind: "call", call: { ...call.call, name: "connector_read" } }, end],
  [{ kind: "call", call: { ...call.call, arguments: null } }, end],
])("rejects unsafe streams before emitting calls %#", async (...frames) => {
  const emitted: unknown[] = [];
  await expect(
    (async () => {
      for await (const e of fixture(...frames).streamChat(request)) emitted.push(e);
    })(),
  ).rejects.toThrow();
  expect(emitted).toEqual([]);
});

it("does not dispatch or retry on transport loss after a call frame", async () => {
  let attempts = 0;
  const adapter = new MuseAdapter(async function* () {
    attempts++;
    yield call;
    throw new Error("disconnected");
  });
  const emitted: unknown[] = [];
  await expect(
    (async () => {
      for await (const event of adapter.streamChat(request)) emitted.push(event);
    })(),
  ).rejects.toThrow("Muse transport interrupted");
  expect(emitted).toEqual([]);
  expect(attempts).toBe(1);
});

it("closes the transport iterator when a streaming consumer cancels", async () => {
  let closed = false;
  const adapter = new MuseAdapter(async function* () {
    try {
      yield { kind: "text", delta: "start" };
      yield call;
      yield end;
    } finally {
      closed = true;
    }
  });
  const stream = adapter.streamChat(request);
  expect((await stream.next()).value).toMatchObject({ type: "text_delta", textDelta: "start" });
  await stream.return();
  expect(closed).toBe(true);
});

it("rejects tool replay across turns", async () => {
  await expect(
    fixture(call, end).chat({
      ...request,
      messages: [
        ...request.messages,
        { role: "assistant", content: "", toolCalls: [call.call] },
        { role: "tool", toolCallId: "c1", content: "[]" },
      ],
    }),
  ).rejects.toThrow("Unexpected Muse tool call");
});

it("redacts synchronous transport startup failures", async () => {
  const adapter = new MuseAdapter(() => {
    throw new Error("authorization: fixture-secret");
  });
  await expect(adapter.chat(request)).rejects.toMatchObject({
    message: "Muse transport interrupted",
  });
});

it("does not expose provider details after a partial text response", async () => {
  const adapter = new MuseAdapter(async function* () {
    yield { kind: "text", delta: "partial" };
    throw new Error("fixture-private-url");
  });
  const stream = adapter.streamChat(request);
  expect((await stream.next()).value).toMatchObject({ textDelta: "partial" });
  await expect(stream.next()).rejects.toMatchObject({ message: "Muse transport interrupted" });
});
