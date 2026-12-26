import type { ChatCompletionRequest } from "@orbaagent/shared";
import { MuseAdapter, type MuseInput } from "./adapters/muse.js";
import { ModelGateway } from "./gateway.js";
import { IntelligenceRouter, type RoutingDecision } from "./router.js";

type Scope = Pick<
  ChatCompletionRequest["trace"],
  "tenantId" | "userId" | "conversationId" | "agentRunId"
>;

// Construct only on the server after authentication. The policy and transport
// are injected by trusted backend code, never deserialized from chat input.
export function createMuseRunGateway(options: {
  scope: Scope;
  modelId: string;
  signal: AbortSignal;
  entitled: (scope: Readonly<Scope>) => boolean;
  transport: (input: MuseInput, signal: AbortSignal) => AsyncIterable<unknown>;
}): ModelGateway {
  const { modelId, signal, entitled, transport } = options;
  const { tenantId, userId, conversationId, agentRunId } = options.scope;
  const scope = Object.freeze({ tenantId, userId, conversationId, agentRunId });
  if (
    !modelId.trim() ||
    Object.values(scope).some((id) => !id?.trim() || id.startsWith("default-"))
  )
    throw new Error("Missing Muse run identity");
  function check() {
    signal.throwIfAborted();
    if (entitled(scope) !== true) throw new Error("Muse access denied");
  }
  check();
  function authorize({ trace }: ChatCompletionRequest) {
    if (
      trace.tenantId !== tenantId ||
      trace.userId !== userId ||
      trace.conversationId !== conversationId ||
      trace.agentRunId !== agentRunId
    )
      throw new Error("Muse run scope mismatch");
    check();
  }
  class RunRouter extends IntelligenceRouter {
    override selectRouting(request: ChatCompletionRequest): RoutingDecision {
      authorize(request);
      return {
        primaryModel: {
          id: modelId,
          name: "Muse",
          provider: "muse",
          capabilities: ["text", "streaming", "tool_calling"],
        },
        fallbackChain: [],
        complexity: "general",
        reason: "Authorized Muse run",
      };
    }
  }
  class ScopedAdapter extends MuseAdapter {
    override streamChat(request: ChatCompletionRequest) {
      authorize(request);
      if (request.modelId !== modelId) throw new Error("Unexpected Muse model");
      return super.streamChat(request);
    }
  }
  const adapter = new ScopedAdapter(async function* (input) {
    check();
    for await (const frame of transport(input, signal)) {
      signal.throwIfAborted();
      yield frame;
    }
    check();
  });
  class RunGateway extends ModelGateway {
    override getAdapterForModel(id: string) {
      if (id !== modelId) throw new Error("Unexpected Muse model");
      return { adapter, providerId: "muse" as const };
    }
  }
  return new RunGateway(undefined, new RunRouter());
}
