import type { ChatCompletionRequest, NormalizedEvent } from "@orbaagent/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { IModelProviderAdapter } from "./adapters/base.js";
import { MODEL_CATALOG } from "./catalog.js";
import { ModelGateway } from "./gateway.js";
import { resetLocalUsage } from "./registry.js";
import { IntelligenceRouter } from "./router.js";

/**
 * Every enabled IONOS model ID in the catalog.
 *
 * Derived from the catalog rather than hardcoded: adding a model previously
 * broke the exhaust-the-pool tests because their fail-lists silently went stale.
 */
function enabledIonosModelIds(): string[] {
  return Object.values(MODEL_CATALOG)
    .filter((m) => m.provider === "ionos" && m.enabled)
    .map((m) => m.id);
}

class MockTestAdapter implements IModelProviderAdapter {
  constructor(
    public readonly providerId: "ionos" | "openrouter",
    public readonly modelFailures: Map<string, { type: "429" | "500" | "401" | "success" }>,
  ) {}

  async *streamChat(
    request: ChatCompletionRequest,
  ): AsyncGenerator<NormalizedEvent, void, unknown> {
    const modelId = request.modelId || "auto";
    const failureConfig = this.modelFailures.get(modelId) || { type: "success" };

    if (failureConfig.type === "429") {
      throw new Error(`429 Rate limit exceeded for model ${modelId}`);
    }
    if (failureConfig.type === "500") {
      throw new Error(`500 Internal server error for model ${modelId}`);
    }
    if (failureConfig.type === "401") {
      throw new Error("401 Unauthorized: Invalid API key");
    }

    yield {
      type: "text_delta",
      traceId: request.trace.traceId,
      textDelta: `Response from ${this.providerId}:${modelId}`,
    };
    yield {
      type: "usage",
      traceId: request.trace.traceId,
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
    };
    yield {
      type: "done",
      traceId: request.trace.traceId,
      finishReason: "stop",
    };
  }

  async chat(request: ChatCompletionRequest) {
    let text = "";
    for await (const ev of this.streamChat(request)) {
      if (ev.type === "text_delta" && ev.textDelta) text += ev.textDelta;
    }
    return {
      text,
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      finishReason: "stop",
    };
  }
}

describe("Model Gateway & Intelligence Pool Failover Architecture", () => {
  let router: IntelligenceRouter;

  beforeEach(() => {
    router = new IntelligenceRouter();
    // Post-9b191fb the primary hosted pool is IONOS with OpenRouter behind
    // it; configure both so routing can select the pool under test.
    process.env.IONOS_API_KEY = "test-ionos-key";
    process.env.ORBA_OPENROUTER_ENABLED = "true";
    process.env.USE_MOCK_PROVIDERS = "true";
    resetLocalUsage();
  });

  it("Test 1: IONOS primary rate limit (429) enters cooldown on that model only and selects next model", async () => {
    // "Hello world" is a fast_response request; the IONOS pool order for it is
    // Qwen/Qwen3.5-9B first, then mistralai/Mistral-Small-24B-Instruct.
    const ionosFailures = new Map<string, { type: "429" | "500" | "401" | "success" }>([
      ["Qwen/Qwen3.5-9B", { type: "429" }],
      ["mistralai/Mistral-Small-24B-Instruct", { type: "success" }],
    ]);

    const gateway = new ModelGateway(
      {
        ionos: new MockTestAdapter("ionos", ionosFailures),
        openrouter: new MockTestAdapter("openrouter", new Map()),
      },
      router,
    );

    const req: ChatCompletionRequest = {
      stream: false,
      modelId: "auto",
      messages: [{ role: "user", content: "Hello world" }],
      trace: {
        traceId: "t1",
        tenantId: "tenant1",
        userId: "user1",
        conversationId: "c1",
        agentRunId: "r1",
      },
    };

    const res = await gateway.chat(req);
    expect(res.text).toContain("mistralai/Mistral-Small-24B-Instruct");
    expect(res.audit.model).toBe("mistralai/Mistral-Small-24B-Instruct");
    expect(res.audit.provider).toBe("ionos");

    // Verify Qwen/Qwen3.5-9B entered cooldown and Mistral remained available
    const qwenRecord = router.getHealthTracker().getRecord("Qwen/Qwen3.5-9B");
    expect(qwenRecord.status).toBe("RATE_LIMITED");
    expect(router.getHealthTracker().isModelEligible("Qwen/Qwen3.5-9B")).toBe(false);
    expect(router.getHealthTracker().isModelEligible("mistralai/Mistral-Small-24B-Instruct")).toBe(
      true,
    );
  });

  it("Test 2: Sequential rate limit failover (Qwen3.5-9B -> 429, Mistral-Small -> 429, GPT-OSS 120B -> success)", async () => {
    const ionosFailures = new Map<string, { type: "429" | "500" | "401" | "success" }>([
      ["Qwen/Qwen3.5-9B", { type: "429" }],
      ["mistralai/Mistral-Small-24B-Instruct", { type: "429" }],
      ["openai/gpt-oss-120b", { type: "success" }],
    ]);

    const gateway = new ModelGateway(
      {
        ionos: new MockTestAdapter("ionos", ionosFailures),
        openrouter: new MockTestAdapter("openrouter", new Map()),
      },
      router,
    );

    const req: ChatCompletionRequest = {
      stream: false,
      modelId: "auto",
      messages: [{ role: "user", content: "Hello world" }],
      trace: {
        traceId: "t2",
        tenantId: "tenant1",
        userId: "user1",
        conversationId: "c1",
        agentRunId: "r2",
      },
    };

    const res = await gateway.chat(req);
    expect(res.text).toContain("openai/gpt-oss-120b");
    expect(res.audit.model).toBe("openai/gpt-oss-120b");
    expect(res.audit.providerAttempts?.length).toBe(3);
    expect(res.audit.providerAttempts?.[0].model).toBe("Qwen/Qwen3.5-9B");
    expect(res.audit.providerAttempts?.[1].model).toBe("mistralai/Mistral-Small-24B-Instruct");
    expect(res.audit.providerAttempts?.[2].model).toBe("openai/gpt-oss-120b");
  });

  it("Test 3: Exhausting all eligible IONOS models triggers OpenRouter auto fallback", async () => {
    // Fail every enabled IONOS model, derived from the catalog so the test
    // cannot silently go stale when a model is added or removed.
    const ionosFailures = new Map<string, { type: "429" | "500" | "401" | "success" }>();
    for (const m of enabledIonosModelIds()) {
      ionosFailures.set(m, { type: "429" });
    }

    const gateway = new ModelGateway(
      {
        ionos: new MockTestAdapter("ionos", ionosFailures),
        openrouter: new MockTestAdapter("openrouter", new Map()),
      },
      router,
    );

    const req: ChatCompletionRequest = {
      stream: false,
      modelId: "auto",
      messages: [{ role: "user", content: "Hello world" }],
      trace: {
        traceId: "t3",
        tenantId: "tenant1",
        userId: "user1",
        conversationId: "c1",
        agentRunId: "r3",
      },
    };

    const res = await gateway.chat(req);
    expect(res.text).toContain("openrouter:openrouter/auto");
    expect(res.audit.provider).toBe("openrouter");
    expect(res.audit.model).toBe("openrouter/auto");
  });

  it("Test 4: OpenRouter auto fails, falls over to OpenRouter free", async () => {
    // Fail every enabled IONOS model, derived from the catalog.
    const ionosFailures = new Map<string, { type: "429" | "500" | "401" | "success" }>();
    for (const m of enabledIonosModelIds()) {
      ionosFailures.set(m, { type: "429" });
    }

    const openrouterFailures = new Map<string, { type: "429" | "500" | "401" | "success" }>([
      ["openrouter/auto", { type: "500" }],
      ["openrouter/free", { type: "success" }],
    ]);

    const gateway = new ModelGateway(
      {
        ionos: new MockTestAdapter("ionos", ionosFailures),
        openrouter: new MockTestAdapter("openrouter", openrouterFailures),
      },
      router,
    );

    const req: ChatCompletionRequest = {
      stream: false,
      modelId: "auto",
      messages: [{ role: "user", content: "Hello world" }],
      trace: {
        traceId: "t4",
        tenantId: "tenant1",
        userId: "user1",
        conversationId: "c1",
        agentRunId: "r4",
      },
    };

    const res = await gateway.chat(req);
    expect(res.text).toContain("openrouter:openrouter/free");
    expect(res.audit.provider).toBe("openrouter");
    expect(res.audit.model).toBe("openrouter/free");
  });

  it("Test 5: IONOS authentication failure (401) marks provider unauthenticated and skips remaining models", async () => {
    const ionosFailures = new Map<string, { type: "429" | "500" | "401" | "success" }>([
      ["Qwen/Qwen3.5-9B", { type: "401" }],
    ]);

    const gateway = new ModelGateway(
      {
        ionos: new MockTestAdapter("ionos", ionosFailures),
        openrouter: new MockTestAdapter("openrouter", new Map()),
      },
      router,
    );

    const req: ChatCompletionRequest = {
      stream: false,
      modelId: "auto",
      messages: [{ role: "user", content: "Hello world" }],
      trace: {
        traceId: "t5",
        tenantId: "tenant1",
        userId: "user1",
        conversationId: "c1",
        agentRunId: "r5",
      },
    };

    const res = await gateway.chat(req);
    expect(res.audit.provider).toBe("openrouter");
    expect(res.audit.model).toBe("openrouter/auto");
    // The 401 marked the IONOS provider unauthenticated...
    expect(router.getProviderHealth("ionos").isAuthenticated).toBe(false);
    // ...and only 1 IONOS attempt was made before fast-skipping the provider
    expect(res.audit.providerAttempts).toBeDefined();
    const ionosAttempts = (res.audit.providerAttempts ?? []).filter((a) => a.provider === "ionos");
    expect(ionosAttempts.length).toBe(1);

    // Subsequent request directly routes to OpenRouter without trying IONOS
    const res2 = await gateway.chat({
      ...req,
      trace: { ...req.trace, traceId: "t5-b" },
    });
    expect(res2.audit.provider).toBe("openrouter");
    expect(res2.audit.providerAttempts).toBeDefined();
    const ionosAttempts2 = (res2.audit.providerAttempts ?? []).filter(
      (a) => a.provider === "ionos",
    );
    expect(ionosAttempts2.length).toBe(0);
  });

  it("Test 6: Model cooldown expiration restores model eligibility", () => {
    const tracker = router.getHealthTracker();
    // Simulate rate limit on GPT-5 with 50ms cooldown
    tracker.recordModelFailure("gpt-5", "RATE_LIMITED", 50);
    expect(tracker.isModelEligible("gpt-5")).toBe(false);

    // Wait for cooldown to expire
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(tracker.isModelEligible("gpt-5")).toBe(true);
        expect(tracker.getRecord("gpt-5").status).toBe("AVAILABLE");
        resolve();
      }, 70);
    });
  });

  it("Test 7: Provider recovery clears model failure states appropriately", () => {
    const tracker = router.getHealthTracker();
    tracker.recordModelFailure("gpt-5", "RATE_LIMITED", 60000);
    tracker.recordModelFailure("gpt-5.1", "TEMPORARILY_FAILED", 60000);

    expect(tracker.isModelEligible("gpt-5")).toBe(false);
    expect(tracker.isModelEligible("gpt-5.1")).toBe(false);

    // Record success on Langdock provider
    router.recordProviderSuccess("langdock");

    expect(tracker.isModelEligible("gpt-5")).toBe(true);
    expect(tracker.isModelEligible("gpt-5.1")).toBe(true);
  });
});
