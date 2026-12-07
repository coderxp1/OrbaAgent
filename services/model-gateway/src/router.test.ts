import type { ChatCompletionRequest } from "@orbaagent/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordLocalUsage, resetLocalUsage } from "./registry.js";
import { IntelligenceRouter } from "./router.js";

describe("IntelligenceRouter", () => {
  let router: IntelligenceRouter;

  beforeEach(() => {
    router = new IntelligenceRouter();
    resetLocalUsage();
  });

  it("should route coding tasks to dynamic Langdock primary model and OpenRouter fallback", () => {
    const req: ChatCompletionRequest = {
      modelId: "user-requested-custom-model", // External choice to ignore
      messages: [
        { role: "user", content: "Build a React component with TypeScript and fix CI bugs" },
      ],
      stream: true,
      trace: {
        traceId: "tr_1",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    const routing = router.selectRouting(req);
    expect(routing.complexity).toBe("coding");
    expect(routing.primaryModel.provider).toBe("langdock");
    expect(routing.fallbackChain.some((m) => m.provider === "openrouter")).toBe(true);
  });

  it("should dynamically select thinking capability model for complex reasoning tasks", () => {
    const req: ChatCompletionRequest = {
      modelId: "auto",
      messages: [
        {
          role: "user",
          content:
            "Explain and analyze why this mathematical theorem holds true and evaluate its formal proof",
        },
      ],
      stream: true,
      trace: {
        traceId: "tr_2",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    const routing = router.selectRouting(req);
    expect(routing.complexity).toBe("high_reasoning");
    expect(routing.primaryModel.provider).toBe("langdock");
    expect(routing.primaryModel.capabilities).toContain("thinking");
  });

  it("should select another eligible Langdock model when primary model quota is exhausted", () => {
    // Record 500 requests for gpt-5.4 under tenant t_1
    for (let i = 0; i < 500; i++) {
      recordLocalUsage("gpt-5.4", 100, "t_1");
    }

    const req: ChatCompletionRequest = {
      modelId: "auto",
      messages: [{ role: "user", content: "Fix code bug in typescript function" }],
      stream: true,
      trace: {
        traceId: "tr_3",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    const routing = router.selectRouting(req);
    expect(routing.primaryModel.id).not.toBe("gpt-5.4");
    expect(routing.primaryModel.provider).toBe("langdock");
  });

  it("should failover to OpenRouter auto and free when Langdock provider is unhealthy", () => {
    // Record repeated failures to trigger Langdock circuit breaker
    router.recordProviderFailure("langdock");
    router.recordProviderFailure("langdock");
    router.recordProviderFailure("langdock");

    const req: ChatCompletionRequest = {
      modelId: "auto",
      messages: [{ role: "user", content: "Write a python script" }],
      stream: true,
      trace: {
        traceId: "tr_4",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    const routing = router.selectRouting(req);
    expect(routing.primaryModel.provider).toBe("openrouter");
    expect(routing.primaryModel.id).toBe("openrouter/auto");
    expect(routing.fallbackChain.some((m) => m.id === "openrouter/free")).toBe(true);
  });

  it("should skip OpenRouter models if OpenRouter is in circuit breaker cooldown", () => {
    // Record failures for OpenRouter
    router.recordProviderFailure("openrouter");
    router.recordProviderFailure("openrouter");
    router.recordProviderFailure("openrouter");

    const req: ChatCompletionRequest = {
      modelId: "auto",
      messages: [{ role: "user", content: "Write a python script" }],
      stream: true,
      trace: {
        traceId: "tr_5",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    const routing = router.selectRouting(req);
    expect(routing.primaryModel.provider).toBe("langdock");
    expect(routing.fallbackChain.some((m) => m.provider === "openrouter")).toBe(false);
  });

  it("should throw a clean error when both Langdock and OpenRouter are in circuit breaker cooldown", () => {
    // Record failures for both providers
    router.recordProviderFailure("langdock");
    router.recordProviderFailure("langdock");
    router.recordProviderFailure("langdock");

    router.recordProviderFailure("openrouter");
    router.recordProviderFailure("openrouter");
    router.recordProviderFailure("openrouter");

    const req: ChatCompletionRequest = {
      modelId: "auto",
      messages: [{ role: "user", content: "Write a python script" }],
      stream: true,
      trace: {
        traceId: "tr_6",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    expect(() => router.selectRouting(req)).toThrow(
      "All provider routes are unavailable or in circuit breaker cooldown",
    );
  });

  it("should directly route to OpenRouter when Langdock encounters authentication failure", () => {
    router.recordAuthFailure("langdock", "Invalid API key");

    const req: ChatCompletionRequest = {
      modelId: "auto",
      messages: [{ role: "user", content: "Write a python script" }],
      stream: true,
      trace: {
        traceId: "tr_auth_1",
        tenantId: "t_1",
        userId: "u_1",
        conversationId: "c_1",
        agentRunId: "r_1",
      },
    };

    const routing = router.selectRouting(req);
    expect(routing.primaryModel.provider).toBe("openrouter");
    expect(routing.primaryModel.id).toBe("openrouter/auto");
  });

  it("should clear model failure counts when provider recovers after cooldown", () => {
    // Record 3 failures for gpt-5.4
    router.recordProviderFailure("langdock", "gpt-5.4");
    router.recordProviderFailure("langdock", "gpt-5.4");
    router.recordProviderFailure("langdock", "gpt-5.4");

    expect(router.getModelFailures("gpt-5.4")).toBe(3);

    // Record success on provider
    router.recordProviderSuccess("langdock");
    expect(router.getModelFailures("gpt-5.4")).toBe(0);
  });

  it("should enforce non-mock policy in production", () => {
    const originalEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      process.env.USE_MOCK_PROVIDERS = "true";
      expect(router.isMockAllowed()).toBe(false);
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });
});

describe("Orba Intelligence Family pinned IONOS routing", () => {
  const prevKey = process.env.IONOS_API_KEY;
  const prevOnly = process.env.ORBA_IONOS_ONLY;
  beforeEach(() => {
    process.env.IONOS_API_KEY = "test-ionos-key";
    process.env.ORBA_IONOS_ONLY = "true";
    resetLocalUsage();
  });
  afterEach(() => {
    if (prevKey === undefined) delete process.env.IONOS_API_KEY; else process.env.IONOS_API_KEY = prevKey;
    if (prevOnly === undefined) delete process.env.ORBA_IONOS_ONLY; else process.env.ORBA_IONOS_ONLY = prevOnly;
  });

  const req = (modelId: string): ChatCompletionRequest => ({
    modelId,
    messages: [{ role: "user", content: "Summarize this document for me" }],
    stream: true,
    trace: { traceId: "tr_intel", tenantId: "t_1", userId: "u_1", conversationId: "c_1", agentRunId: "r_1" },
  });

  it("routes Orba Light's pinned model to Mistral Small only", () => {
    const routing = new IntelligenceRouter().selectRouting(req("mistralai/Mistral-Small-24B-Instruct"));
    expect(routing.primaryModel.id).toBe("mistralai/Mistral-Small-24B-Instruct");
    expect(routing.primaryModel.provider).toBe("ionos");
  });

  it("routes Orba Pro/Max's pinned model to GPT-OSS 120B only", () => {
    const routing = new IntelligenceRouter().selectRouting(req("openai/gpt-oss-120b"));
    expect(routing.primaryModel.id).toBe("openai/gpt-oss-120b");
    expect(routing.primaryModel.provider).toBe("ionos");
  });
});
