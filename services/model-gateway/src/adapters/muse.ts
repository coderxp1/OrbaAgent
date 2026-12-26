import {
  type ChatCompletionRequest,
  type NormalizedEvent,
  type ToolCall,
  ToolCallSchema,
  UsageStatsSchema,
} from "@orbaagent/shared";
import { z } from "zod";
import type { IModelProviderAdapter } from "./base.js";

// Internal transport contract only. No endpoint, credentials or automatic fallback.
const frame = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), delta: z.string() }),
  z.object({
    kind: z.literal("call"),
    call: ToolCallSchema.pick({ id: true, name: true, arguments: true }),
  }),
  z.object({
    kind: z.literal("end"),
    usage: UsageStatsSchema,
    reason: z.enum(["stop", "tool_calls", "length"]),
  }),
]);
export type MuseInput = ReturnType<typeof projectInput>;
export type MuseTransport = (input: MuseInput) => AsyncIterable<unknown>;

function projectInput(r: ChatCompletionRequest) {
  if (r.attachments?.length) throw new Error("Unsupported Muse attachments");
  return {
    modelId: r.modelId,
    systemPrompt: r.systemPrompt,
    tools: r.tools,
    temperature: r.temperature,
    maxTokens: r.maxTokens,
    messages: r.messages.map((m) => {
      if (typeof m.content !== "string" || m.attachments?.length || m.toolResults?.length)
        throw new Error("Unsupported Muse message");
      return {
        role: m.role,
        content: m.content,
        toolCallId: m.toolCallId,
        toolCalls: m.toolCalls?.map(({ id, name, arguments: args }) => ({
          id,
          name,
          arguments: args,
        })),
      };
    }),
  };
}

// Keep upstream exception messages, headers and URLs out of gateway errors.
async function* safeFrames(transport: MuseTransport, input: MuseInput) {
  try {
    yield* transport(input);
  } catch {
    throw new Error("Muse transport interrupted");
  }
}

export class MuseAdapter implements IModelProviderAdapter {
  readonly providerId = "muse";
  constructor(private readonly transport?: MuseTransport) {}

  async *streamChat(r: ChatCompletionRequest): AsyncGenerator<NormalizedEvent, void, unknown> {
    if (!this.transport) throw new Error("Muse transport disabled");
    const traceId = r.trace.traceId;
    const ids = new Set(r.messages.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []));
    const calls: ToolCall[] = [];
    let end: Extract<z.infer<typeof frame>, { kind: "end" }> | undefined;
    for await (const raw of safeFrames(this.transport, projectInput(r))) {
      const parsed = frame.safeParse(raw);
      if (end || !parsed.success) throw new Error("Invalid Muse stream");
      const f = parsed.data;
      if (f.kind === "text") yield { type: "text_delta", traceId, textDelta: f.delta };
      else if (f.kind === "call") {
        if (
          !f.call.id.trim() ||
          ids.has(f.call.id) ||
          !r.tools?.some((t) => t.name === f.call.name)
        )
          throw new Error("Unexpected Muse tool call");
        ids.add(f.call.id);
        calls.push(f.call);
      } else end = f;
    }
    // Never dispatch partial or inconsistent calls. Runtime authorization still applies.
    if (!end || (end.reason === "tool_calls") !== calls.length > 0)
      throw new Error("Incomplete Muse stream");
    for (const toolCall of calls) yield { type: "tool_call_start", traceId, toolCall };
    yield { type: "usage", traceId, usage: end.usage };
    yield { type: "done", traceId, finishReason: end.reason };
  }

  async chat(r: ChatCompletionRequest) {
    let text = "";
    let finishReason = "";
    const toolCalls: ToolCall[] = [];
    let usage: NormalizedEvent["usage"];
    for await (const e of this.streamChat(r)) {
      text += e.textDelta ?? "";
      if (e.toolCall) toolCalls.push(e.toolCall);
      if (e.usage) usage = e.usage;
      if (e.finishReason) finishReason = e.finishReason;
    }
    if (!usage) throw new Error("Missing Muse usage");
    return { text, toolCalls, usage, finishReason };
  }
}
