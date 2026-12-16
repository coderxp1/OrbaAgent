import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatCompletionRequest } from "@orbaagent/shared";
import { afterEach, expect, it, vi } from "vitest";
import { ModelGateway } from "./gateway.js";
import { getModelSpec } from "./registry.js";
import { IntelligenceRouter } from "./router.js";

const model = getModelSpec("openai/gpt-oss-120b");
const request: ChatCompletionRequest = {
  modelId: "auto",
  messages: [{ role: "user", content: "Summarize this fixture." }],
  stream: true,
  trace: { traceId: "trace", tenantId: "tenant", userId: "user", agentRunId: "job", conversationId: "conversation" },
};

let dir: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function configureBudget() {
  dir = mkdtempSync(join(tmpdir(), "orba-gateway-budget-"));
  const file = join(dir, "usage.sqlite");
  for (const [name, value] of Object.entries({
    ORBA_IONOS_BUDGET_REQUIRED: "true",
    ORBA_INFERENCE_BUDGET_DB: file,
    ORBA_INFERENCE_MAX_OUTPUT_TOKENS: "10",
    ORBA_INFERENCE_GLOBAL_BUDGET: "800",
    ORBA_INFERENCE_CUSTOMER_BUDGET: "800",
    ORBA_INFERENCE_TASK_BUDGET: "800",
    ORBA_INFERENCE_MAX_ITERATIONS: "3",
    IONOS_MAX_RETRIES: "0",
  })) vi.stubEnv(name, value);

  return file;
}

it("reserves shared budget before dispatch and settles completed usage", async () => {
  const file = configureBudget();
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const streamChat = vi.fn(async function* (input: ChatCompletionRequest) {
    expect(input.maxTokens).toBe(10);
    entered();
    await held;
    yield { type: "usage" as const, traceId: input.trace.traceId,
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } };
  });
  const router = new IntelligenceRouter();
  vi.spyOn(router, "selectRouting").mockReturnValue({
    primaryModel: { ...model, contextWindow: 2 }, fallbackChain: [],
    reason: "fixture", complexity: "general",
  });
  const adapter = { providerId: "ionos" as const, streamChat, chat: vi.fn() };
  const first = new ModelGateway({ ionos: adapter }, router);
  const second = new ModelGateway({ ionos: adapter }, router);
  const running = first.chat(request);
  await started;
  try {
    await second.chat(request);
    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(second.auditLogs.at(-1)?.status).toBe("error");
  } finally {
    finish();
    await running;
  }
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("SELECT charged, prompt, completion FROM inference_usage").all())
      .toEqual([{ charged: 95, prompt: 2, completion: 1 }]);
  } finally {
    db.close();
  }
});

it("keeps the reservation after consumer cancellation and blocks spending on reopen", async () => {
  const file = configureBudget();
  const streamChat = vi.fn(async function* (input: ChatCompletionRequest) {
    yield { type: "thinking_delta" as const, traceId: input.trace.traceId, thinkingDelta: "Working" };
  });
  const router = new IntelligenceRouter();
  vi.spyOn(router, "selectRouting").mockReturnValue({
    primaryModel: { ...model, contextWindow: 2 }, fallbackChain: [],
    reason: "fixture", complexity: "general",
  });
  const adapter = { providerId: "ionos" as const, streamChat, chat: vi.fn() };
  const gateway = new ModelGateway({ ionos: adapter }, router);
  const stream = gateway.streamChat(request);
  await stream.next();
  await stream.return();
  const reopened = new ModelGateway({ ionos: adapter }, router);
  await reopened.chat(request);
  expect(streamChat).toHaveBeenCalledTimes(1);
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("SELECT charged, prompt, completion FROM inference_usage").all())
      .toEqual([{ charged: 680, prompt: null, completion: null }]);
  } finally {
    db.close();
  }
});

it("reserves again before fallback and never dispatches when the failed attempt consumed the ceiling", async () => {
  const file = configureBudget();
  const streamChat = vi.fn(async function* (input: ChatCompletionRequest) {
    yield { type: "error" as const, traceId: input.trace.traceId,
      error: { code: "provider_unavailable", message: "Provider unavailable", retryable: true } };
  });
  const router = new IntelligenceRouter();
  vi.spyOn(router, "selectRouting").mockReturnValue({
    primaryModel: { ...model, contextWindow: 2 },
    fallbackChain: [{ ...getModelSpec("mistralai/Mistral-Small-24B-Instruct"), contextWindow: 2 }],
    reason: "fixture", complexity: "general",
  });
  const gateway = new ModelGateway({ ionos: { providerId: "ionos", streamChat, chat: vi.fn() } }, router);
  await gateway.chat(request);
  expect(streamChat).toHaveBeenCalledTimes(1);
  expect(gateway.auditLogs.at(-1)?.providerAttempts).toEqual([
    expect.objectContaining({ model: "openai/gpt-oss-120b", status: "error" }),
    expect.objectContaining({ model: "mistralai/Mistral-Small-24B-Instruct", status: "error", errorMessage: "Inference budget exhausted" }),
  ]);
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("SELECT charged, prompt, completion FROM inference_usage").all())
      .toEqual([{ charged: 680, prompt: null, completion: null }]);
  } finally {
    db.close();
  }
});
