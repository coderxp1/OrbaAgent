import { z } from "zod";
import type { MuseInput } from "./muse.js";

const completed = z.object({
  status: z.literal("completed"),
  error: z.null().optional(),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
  }),
  output: z.array(
    z.object({ type: z.enum(["function_call", "message", "reasoning"]) }).passthrough(),
  ),
});
const fn = z.object({
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
  status: z.literal("completed").optional(),
});

function history(input: MuseInput) {
  const items: Record<string, unknown>[] = [];
  if (input.systemPrompt) items.push({ role: "system", content: input.systemPrompt });
  const pending = new Set<string>();
  for (const m of input.messages) {
    if (m.role === "tool") {
      if (!m.toolCallId || !pending.delete(m.toolCallId)) throw new Error("Unpaired tool result");
      items.push({ type: "function_call_output", call_id: m.toolCallId, output: m.content });
      continue;
    }
    if (pending.size) throw new Error("Missing tool result");
    if (m.content) items.push({ role: m.role, content: m.content });
    for (const c of m.toolCalls ?? []) {
      if (m.role !== "assistant" || pending.has(c.id)) throw new Error("Invalid call history");
      pending.add(c.id);
      items.push({
        type: "function_call",
        call_id: c.id,
        name: c.name,
        arguments: JSON.stringify(c.arguments),
      });
    }
  }
  if (pending.size) throw new Error("Missing tool result");
  return items;
}

// Meta Responses API. Only terminal, fully assembled function calls can reach Orba.
export async function* metaResponses(
  input: MuseInput,
  signal: AbortSignal,
  apiKey: string,
  safetyId: string,
) {
  const payload = {
    model: input.modelId,
    store: false,
    stream: true,
    safety_identifier: safetyId,
    input: history(input),
    tools: input.tools?.map(({ name, description, parameters }) => ({
      type: "function",
      name,
      description,
      parameters,
      strict: false,
    })),
    max_output_tokens: Math.min(input.maxTokens ?? 8192, 8192),
  };
  const response = await fetch("https://api.meta.ai/v1/responses", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.startsWith("text/event-stream")
  ) {
    await response.body?.cancel();
    throw new Error("Muse request rejected");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Missing Muse completion");
      bytes += value.byteLength;
      if (bytes > 8 * 1024 * 1024) throw new Error("Muse response too large");
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (!boundary) break;
        const data = buffer
          .slice(0, boundary.index)
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (!data) continue;
        const event = JSON.parse(data);
        if (["error", "response.failed", "response.incomplete"].includes(event.type))
          throw new Error("Unsuccessful Muse response");
        if (event.type === "response.output_text.delta")
          yield { kind: "text", delta: z.string().parse(event.delta) };
        if (event.type !== "response.completed") continue;
        const result = completed.parse(event.response);
        const calls = result.output
          .filter((item) => item.type === "function_call")
          .map((item) => fn.parse(item));
        for (const c of calls)
          yield {
            kind: "call",
            call: { id: c.call_id, name: c.name, arguments: JSON.parse(c.arguments) },
          };
        yield {
          kind: "end",
          reason: calls.length ? "tool_calls" : "stop",
          usage: {
            promptTokens: result.usage.input_tokens,
            completionTokens: result.usage.output_tokens,
            totalTokens: result.usage.total_tokens,
          },
        };
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
