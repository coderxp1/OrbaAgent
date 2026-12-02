import { randomUUID } from "node:crypto";
import { rateLimited } from "@/lib/auth/flows";
import { ToolRegistry } from "@orbaagent/agent-runtime";
import { AgentOrchestrator } from "@orbaagent/orchestrator";
import type { PrincipalScope } from "@orbaagent/shared/durable-contracts";

const maxMessageLength = 4000;
const maxHistory = 6;
type HistoryMessage = { role: "user" | "assistant"; content: string };

function isPrompt(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxMessageLength && value.trim().length > 0;
}

function isHistoryMessage(value: unknown): value is HistoryMessage {
  if (!value || typeof value !== "object" || !("role" in value) || !("content" in value))
    return false;
  return (
    (value.role === "user" || value.role === "assistant") &&
    isPrompt(value.content) &&
    Object.keys(value).length === 2
  );
}

function parseArgs(args: unknown) {
  if (!args || typeof args !== "object" || !("message" in args) || !isPrompt(args.message))
    return null;
  if (Object.keys(args).some((key) => key !== "message" && key !== "history")) return null;
  const history = "history" in args ? args.history : [];
  if (!Array.isArray(history) || history.length > maxHistory || !history.every(isHistoryMessage))
    return null;
  return { message: args.message.trim(), history };
}

export const orbaChatTool = {
  name: "chat_with_orba",
  description:
    "Ask Orba a question or continue a text conversation. Include relevant earlier turns as history when needed.",
  inputSchema: {
    type: "object",
    properties: {
      message: { type: "string", minLength: 1, maxLength: maxMessageLength },
      history: {
        type: "array",
        maxItems: maxHistory,
        items: {
          type: "object",
          properties: {
            role: { type: "string", enum: ["user", "assistant"] },
            content: { type: "string", minLength: 1, maxLength: maxMessageLength },
          },
          required: ["role", "content"],
          additionalProperties: false,
        },
      },
    },
    required: ["message"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

function result(text: string, isError = false) {
  return { content: [{ type: "text", text }], ...(isError && { isError }) };
}

export async function chatWithOrba(scope: PrincipalScope, args: unknown) {
  const parsed = parseArgs(args);
  if (!parsed) return result("Provide a message and up to six earlier text messages.", true);
  if (rateLimited(`mcp-chat:${scope.tenantId}:${scope.userId}`, 10, 60_000))
    return result("Orba chat is busy. Try again in a minute.", true);

  const traceId = randomUUID();
  const orchestrator = new AgentOrchestrator({
    registry: new ToolRegistry({ allowedToolNames: [] }),
    maxIterations: 1,
  });
  const { message, history } = parsed;
  try {
    let text = "";
    let failed = false;
    for await (const event of orchestrator.executeAgentLoop({
      modelId: "auto",
      messages: [...history, { role: "user", content: message }],
      stream: true,
      maxTokens: 1024,
      trace: { ...scope, traceId, conversationId: traceId, agentRunId: traceId },
    })) {
      if (event.type === "text_delta" && event.textDelta) text += event.textDelta;
      if (event.type === "error") failed = true;
    }
    if (!failed && text.trim()) return result(text.trim());
  } catch {
    // Provider failures can contain private endpoints and credentials.
  }
  return result("Orba could not complete the chat request. Try again.", true);
}
