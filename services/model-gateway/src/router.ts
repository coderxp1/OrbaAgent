import * as fs from "node:fs";
import type { ChatCompletionRequest, ModelSpec, ProviderId } from "@orbaagent/shared";
import { GpuAdmissionController } from "./admission.js";
import {
  MODEL_CATALOG,
  type ModelDefinition,
  resolveCapabilityAlias,
  toModelSpec,
} from "./catalog.js";
import { type ModelHealthStatus, ModelHealthTracker } from "./health.js";
import { hasConfirmedCapability, isLocalQuotaExhausted } from "./registry.js";

export type TaskComplexity = "high_reasoning" | "coding" | "vision" | "fast_response" | "general";

export interface ProviderHealth {
  consecutiveFailures: number;
  lastFailureTime?: number;
  isHealthy: boolean;
  isAuthenticated: boolean;
  authError?: string;
}

export interface RoutingDecision {
  primaryModel: ModelSpec;
  fallbackChain: ModelSpec[];
  complexity: TaskComplexity;
  reason: string;
}

export class IntelligenceRouter {
  private readonly providerHealthMap: Map<ProviderId, ProviderHealth> = new Map([
    ["ollama", { consecutiveFailures: 0, isHealthy: true, isAuthenticated: true }],
    ["openrouter", { consecutiveFailures: 0, isHealthy: true, isAuthenticated: true }],
    ["ionos", { consecutiveFailures: 0, isHealthy: true, isAuthenticated: true }],
  ]);

  private readonly healthTracker: ModelHealthTracker;
  private readonly admissionController: GpuAdmissionController;
  private readonly cooldownMs = 60000; // 1 minute circuit breaker cooldown

  constructor(
    customHealthTracker?: ModelHealthTracker,
    customAdmissionController?: GpuAdmissionController,
  ) {
    this.healthTracker = customHealthTracker || new ModelHealthTracker(this.cooldownMs);
    this.admissionController = customAdmissionController || new GpuAdmissionController();
  }

  public getHealthTracker(): ModelHealthTracker {
    return this.healthTracker;
  }

  public getAdmissionController(): GpuAdmissionController {
    return this.admissionController;
  }

  isProviderConfigured(providerId: ProviderId): boolean {
    if (providerId === "ollama") {
      // Ollama requires explicit enablement via OLLAMA_ENABLED or OLLAMA_BASE_URL
      return (
        process.env.OLLAMA_ENABLED === "true" ||
        Boolean(process.env.OLLAMA_BASE_URL && process.env.OLLAMA_BASE_URL.trim().length > 0)
      );
    }
    if (providerId === "ionos") {
      if (process.env.IONOS_ENABLED === "false") return false;
      const file =
        process.env.IONOS_API_KEY_FILE ||
        process.env.IONOS_TOKEN_FILE ||
        "/opt/orbaagent-staging/secrets/ionos.token";
      if (file) {
        try {
          if (fs.existsSync(file)) return true;
        } catch {
          // ignore read error
        }
      }
      const key =
        process.env.IONOS_API_TOKEN ||
        process.env.IONOS_API_KEY ||
        process.env.IONOS_TOKEN;
      return (
        Boolean(key && key !== "undefined" && key.trim().length > 0) ||
        process.env.IONOS_ENABLED === "true"
      );
    }
    if (process.env.NODE_ENV === "test") {
      return true;
    }
    if (providerId === "langdock") return false;

    if (providerId === "openrouter") {
      const key = process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API;
      return Boolean(key && key !== "undefined" && key.trim().length > 0);
    }
    return false;
  }

  recordAuthFailure(providerId: ProviderId, error: string): void {
    const health = this.providerHealthMap.get(providerId) || {
      consecutiveFailures: 0,
      isHealthy: true,
      isAuthenticated: true,
    };
    health.consecutiveFailures += 3;
    health.isHealthy = false;
    health.isAuthenticated = false;
    health.authError = error;
    health.lastFailureTime = Date.now();
    this.providerHealthMap.set(providerId, health);
  }

  recordProviderFailure(providerId: ProviderId, modelId?: string): void {
    const health = this.providerHealthMap.get(providerId) || {
      consecutiveFailures: 0,
      isHealthy: true,
      isAuthenticated: true,
    };
    health.consecutiveFailures += 1;
    health.lastFailureTime = Date.now();
    if (health.consecutiveFailures >= 3) {
      health.isHealthy = false;
    }
    this.providerHealthMap.set(providerId, health);

    if (modelId) {
      this.healthTracker.recordModelFailure(modelId, "TEMPORARILY_FAILED", undefined);
    }
  }

  recordModelRateLimit(modelId: string, retryAfterMs?: number): void {
    this.healthTracker.recordModelFailure(modelId, "RATE_LIMITED", retryAfterMs);
  }

  recordProviderSuccess(providerId: ProviderId, modelId?: string): void {
    this.providerHealthMap.set(providerId, {
      consecutiveFailures: 0,
      isHealthy: true,
      isAuthenticated: true,
    });

    if (modelId) {
      this.healthTracker.recordModelSuccess(modelId);
    } else {
      this.healthTracker.clearProviderFailures(providerId);
    }
  }

  getModelFailures(modelId: string): number {
    const rec = this.healthTracker.getRecord(modelId);
    return rec.failureCount;
  }

  getProviderHealth(providerId: ProviderId): ProviderHealth {
    const health = this.providerHealthMap.get(providerId) || {
      consecutiveFailures: 0,
      isHealthy: true,
      isAuthenticated: true,
    };
    if (!health.isHealthy && health.lastFailureTime) {
      if (Date.now() - health.lastFailureTime > this.cooldownMs) {
        health.isHealthy = true;
        health.consecutiveFailures = 0;
        health.isAuthenticated = true;
        health.authError = undefined;

        this.healthTracker.clearProviderFailures(providerId);
      }
    }
    return health;
  }

  /**
   * Classify user prompt, task complexity, context requirements, tool dependencies, and capabilities.
   */
  classifyTask(request: ChatCompletionRequest): TaskComplexity {
    const userMessages = request.messages.filter((m) => m.role === "user");

    let hasExplicitImagePart = false;

    const fullText = (userMessages.length > 0 ? userMessages : request.messages)
      .map((m: any) => {
        if (typeof m.content === "string") return m.content;
        if (Array.isArray(m.content)) {
          return m.content
            .map((part: any) => {
              if (part.type === "image_url") {
                hasExplicitImagePart = true;
                return "";
              }
              if (part.type === "text") return part.text || "";
              return "";
            })
            .join(" ");
        }
        return "";
      })
      .join(" ")
      .toLowerCase();

    // Check for vision requirement
    const hasVisionKey =
      hasExplicitImagePart ||
      fullText.includes("image") ||
      fullText.includes("screenshot") ||
      fullText.includes("picture");
    if (hasVisionKey) {
      return "vision";
    }

    // Check for coding/engineering/architecture requirement
    const codingKeywords = [
      "code",
      "build",
      "function",
      "fix",
      "bug",
      "terminal",
      "git",
      "github",
      "repo",
      "test",
      "docker",
      "deploy",
      "script",
      "app",
      "react",
      "next.js",
      "typescript",
      "python",
      "api",
      "refactor",
      "ci/cd",
    ];
    const isCodingTask =
      codingKeywords.some((kw) => fullText.includes(kw)) ||
      Boolean(request.tools && request.tools.length > 0);
    if (isCodingTask) {
      return "coding";
    }

    // Check for complex reasoning
    const reasoningKeywords = ["explain", "analyze", "compare", "plan", "solve", "prove", "math"];
    if (reasoningKeywords.some((kw) => fullText.includes(kw)) || fullText.length > 300) {
      return "high_reasoning";
    }

    // Quick/simple query
    if (fullText.length < 50) {
      return "fast_response";
    }

    return "general";
  }

  /**
   * Dynamic Capability-Based Intelligence Routing:
   * Selects eligible local models from the Ollama Model Pool on GPU 1 when capable and admitted.
   * If local models are unavailable, saturated, or in cooldown, seamlessly escalates to authorized hosted inference,
   * then falls back to OpenRouter.
   */
  selectRouting(request: ChatCompletionRequest): RoutingDecision {
    const rawModelId = request.modelId;
    const isAuto = rawModelId === "auto" || !rawModelId;
    const resolvedModelId = !isAuto ? resolveCapabilityAlias(rawModelId) : undefined;
    const effectiveRequest = resolvedModelId ? { ...request, modelId: resolvedModelId } : request;

    const classified = this.classifyTask(effectiveRequest);
    const phase = effectiveRequest.workPhase;
    // Keep actual image inputs on vision-capable routes even when a caller supplies a phase.
    const hasImages = effectiveRequest.messages.some(message =>
      Array.isArray(message.content) && message.content.some(part => part.type === "image_url"));
    const complexity = phase === "visual_review" || hasImages ? "vision"
      : phase === "creative_design" || phase === "reasoning" ? "high_reasoning"
      : phase === "engineering" ? "coding"
      : phase === "routine" ? "fast_response" : classified;
    const ollamaHealth = this.getProviderHealth("ollama");
    const openrouterHealth = this.getProviderHealth("openrouter");
    const ionosHealth = this.getProviderHealth("ionos");

    const tenantId = effectiveRequest.trace?.tenantId;

    const needsVision = complexity === "vision";
    const needsReasoning = complexity === "high_reasoning";
    const needsTools =
      Boolean(effectiveRequest.tools && effectiveRequest.tools.length > 0) ||
      complexity === "coding";

    const isOllamaConfigured = this.isProviderConfigured("ollama");
    const isOllamaAvailable = ollamaHealth.isHealthy && isOllamaConfigured;


    const isOpenRouterConfigured = (process.env.ORBA_OPENROUTER_ENABLED === "true" || this.isMockAllowed()) &&
      (this.isProviderConfigured("openrouter") || this.isMockAllowed());
    const isOpenRouterAvailable =
      openrouterHealth.isHealthy && openrouterHealth.isAuthenticated && isOpenRouterConfigured;

    const isIonosConfigured = this.isProviderConfigured("ionos");
    const isIonosAvailable =
      ionosHealth.isHealthy && ionosHealth.isAuthenticated && isIonosConfigured;

    const requestedDef = resolvedModelId
      ? (MODEL_CATALOG[resolvedModelId] ||
         Object.values(MODEL_CATALOG).find(
           (m) => m.id.toLowerCase() === resolvedModelId.toLowerCase()
         ))
      : undefined;

    // Filter and sort eligible Local Ollama models
    const allOllamaDefs = Object.values(MODEL_CATALOG).filter(
      (m) => m.provider === "ollama" && m.enabled,
    );

    const eligibleOllamaDefs = isOllamaAvailable
      ? allOllamaDefs
          .filter((def) => !requestedDef || requestedDef.provider !== "ollama" || def.id === requestedDef.id)
          .filter((def) => !needsVision || def.capabilities.vision)
          .filter((def) => !needsReasoning || def.capabilities.reasoning)
          .filter((def) => !needsTools || def.capabilities.toolCalling)
          .filter((def) => !isLocalQuotaExhausted(def.id, tenantId))
          .filter((def) => this.healthTracker.isModelEligible(def.id))
          .filter((def) => this.admissionController.evaluateAdmission(def.id).admitted)
      : [];

    eligibleOllamaDefs.sort((a, b) => {
      let prioA = a.priority.general;
      let prioB = b.priority.general;
      if (complexity === "coding") {
        prioA = a.priority.coding;
        prioB = b.priority.coding;
      } else if (complexity === "high_reasoning") {
        prioA = a.priority.reasoning;
        prioB = b.priority.reasoning;
      } else if (complexity === "fast_response") {
        prioA = a.priority.fast;
        prioB = b.priority.fast;
      }
      return prioA - prioB;
    });

    const sortedOllamaModels: ModelSpec[] = eligibleOllamaDefs.map((def) => toModelSpec(def));

    // Filter eligible IONOS models from catalog
    const allIonosDefs = Object.values(MODEL_CATALOG).filter(
      (m) => m.provider === "ionos" && m.enabled,
    );

    const eligibleIonosDefs = isIonosAvailable
      ? allIonosDefs
          .filter((def) => !requestedDef || requestedDef.provider !== "ionos" || def.id === requestedDef.id)
          .filter((def) => !needsVision || def.capabilities.vision)
          .filter((def) => !needsReasoning || def.capabilities.reasoning)
          .filter((def) => !needsTools || def.capabilities.toolCalling)
          // The local usage counter is a soft cost guard for AUTO
          // routing. It must never veto the model an intelligence
          // profile explicitly pinned: on 2026-12-07 a heavy test day
          // crossed the in-memory 250k-token default mid-assignment
          // and every subsequent Pro run died with
          // ALL_PROVIDERS_UNAVAILABLE although the provider was
          // healthy. Pinned models skip the quota filter; financial
          // safeguards live in per-tenant budgets and usage metering.
          .filter((def) => (requestedDef?.provider === "ionos" && def.id === requestedDef.id) || !isLocalQuotaExhausted(def.id, tenantId))
          .filter((def) => this.healthTracker.isModelEligible(def.id))
      : [];

    eligibleIonosDefs.sort((a, b) => {
      let prioA = a.priority.general;
      let prioB = b.priority.general;
      if (complexity === "coding") {
        prioA = a.priority.coding;
        prioB = b.priority.coding;
      } else if (complexity === "high_reasoning") {
        prioA = a.priority.reasoning;
        prioB = b.priority.reasoning;
      } else if (complexity === "fast_response") {
        prioA = a.priority.fast;
        prioB = b.priority.fast;
      }
      return prioA - prioB;
    });

    const sortedIonosModels: ModelSpec[] = eligibleIonosDefs.map((def) => toModelSpec(def));

    // IONOS-only deployments must fail closed instead of crossing into other billing accounts.
    if (process.env.ORBA_IONOS_ONLY === "true" || requestedDef?.provider === "ionos") {
      if (rawModelId && rawModelId !== "auto" && requestedDef?.provider !== "ionos") {
        throw new Error("Requested model is not approved for IONOS Chat");
      }
      const priority = ["openai/gpt-oss-120b", "mistralai/Mistral-Small-24B-Instruct"];
      const approved = requestedDef?.provider === "ionos" ? sortedIonosModels
        : priority.flatMap(id => sortedIonosModels.filter(model => model.id === id));
      const [primaryModel, ...remaining] = approved;
      if (!primaryModel) throw new Error("No approved IONOS model can handle this request");
      const rates: Record<string, readonly [number, number]> = {
        "Qwen/Qwen3.5-9B": [10, 15],
        "mistralai/Mistral-Small-24B-Instruct": [10, 30],
        "openai/gpt-oss-120b": [15, 65],
        "meta-llama/Llama-3.3-70B-Instruct": [65, 65],
      };
      const [input, output] = rates[primaryModel.id];
      return {
        primaryModel,
        fallbackChain: remaining.filter(({ id }) => rates[id][0] <= input && rates[id][1] <= output),
        reason: "Approved IONOS routing",
        complexity,
      };
    }


    // Filter eligible OpenRouter models from catalog
    const allOpenRouterDefs = Object.values(MODEL_CATALOG).filter(
      (m) => m.provider === "openrouter" && m.enabled,
    );

    const eligibleOpenRouterDefs = isOpenRouterAvailable
      ? allOpenRouterDefs
          .filter((def) => !requestedDef || requestedDef.provider !== "openrouter" || def.id === requestedDef.id)
          .filter((def) => !needsVision || def.capabilities.vision)
          .filter((def) => !needsReasoning || def.capabilities.reasoning)
          .filter((def) => !needsTools || def.capabilities.toolCalling)
          .filter((def) => !isLocalQuotaExhausted(def.id, tenantId))
          .filter((def) => this.healthTracker.isModelEligible(def.id))
      : [];

    eligibleOpenRouterDefs.sort((a, b) => a.priority.general - b.priority.general);
    const eligibleOpenRouter: ModelSpec[] = eligibleOpenRouterDefs.map((def) => toModelSpec(def));

    let primaryModel: ModelSpec | undefined;
    let fallbackChain: ModelSpec[] = [];

    // If an explicit model from the catalog was requested and its provider is available:
    if (requestedDef) {
      if (requestedDef.provider === "ollama" && sortedOllamaModels.length > 0) {
        primaryModel = sortedOllamaModels.find((m) => m.id === requestedDef.id) || sortedOllamaModels[0];
        const remainingOllama = sortedOllamaModels.filter((m) => m.id !== primaryModel?.id);
        fallbackChain = [
          ...remainingOllama,
          ...sortedIonosModels,
          ...eligibleOpenRouter,
        ];
      } else if (requestedDef.provider === "openrouter" && eligibleOpenRouter.length > 0) {
        primaryModel = eligibleOpenRouter.find((m) => m.id === requestedDef.id) || eligibleOpenRouter[0];
        const remainingOpenRouter = eligibleOpenRouter.filter((m) => m.id !== primaryModel?.id);
        fallbackChain = [
          ...remainingOpenRouter,
          ...sortedIonosModels,
          ...sortedOllamaModels,
        ];
      }
    }

    if (!primaryModel) {
      // Determine whether to prioritize Local Ollama or IONOS based on task complexity
      // Local models are preferred for coding and vision when local is enabled.
      const preferLocal =
        sortedOllamaModels.length > 0 &&
        (!isAuto || sortedIonosModels.length === 0 || complexity === "coding" || complexity === "vision");

      if (preferLocal && sortedOllamaModels.length > 0) {
        primaryModel = sortedOllamaModels[0];
        const remainingOllama = sortedOllamaModels.slice(1);
        fallbackChain = [
          ...remainingOllama,
          ...sortedIonosModels,
          ...eligibleOpenRouter,
        ];
      } else if (sortedIonosModels.length > 0) {
        primaryModel = sortedIonosModels[0];
        const remainingIonos = sortedIonosModels.slice(1);
        fallbackChain = [
          ...remainingIonos,
          ...sortedOllamaModels,
          ...eligibleOpenRouter,
        ];
      } else if (sortedOllamaModels.length > 0) {
        primaryModel = sortedOllamaModels[0];
        const remainingOllama = sortedOllamaModels.slice(1);
        fallbackChain = [...remainingOllama, ...eligibleOpenRouter];
      } else if (eligibleOpenRouter.length > 0) {
        primaryModel = eligibleOpenRouter[0];
        fallbackChain = eligibleOpenRouter.slice(1);
      } else {
        const ollamaStatus = !isOllamaConfigured
          ? "unconfigured"
          : !ollamaHealth.isHealthy
            ? "cooldown"
            : "no eligible or admitted models";

        const ionosStatus = !isIonosConfigured
          ? "unconfigured"
          : !ionosHealth.isAuthenticated
            ? "unauthenticated"
            : !ionosHealth.isHealthy
              ? "cooldown"
              : "no eligible models";

        const openrouterStatus = !isOpenRouterConfigured
          ? "unconfigured"
          : !openrouterHealth.isAuthenticated
            ? "unauthenticated"
            : !openrouterHealth.isHealthy
              ? "cooldown"
              : "no eligible models";

        throw new Error(
          `All provider routes are unavailable or in circuit breaker cooldown (Local Ollama: ${ollamaStatus}, IONOS: ${ionosStatus}, OpenRouter: ${openrouterStatus}).`,
        );
      }
    }

    // Human-readable reason ONLY. Internal provider/model identifiers must not
    // appear here: this string is part of the RoutingDecision contract and could
    // be surfaced in UI or diagnostics. Detailed IDs stay on primaryModel /
    // fallbackChain and in the server-side gateway audit log.
    const ollamaFallbacks = fallbackChain.filter((m) => m.provider === "ollama").length;
    const ionosFallbacks = fallbackChain.filter((m) => m.provider === "ionos").length;
    const openrouterFallbacks = fallbackChain.filter((m) => m.provider === "openrouter").length;

    const primaryProviderLabel =
      primaryModel.provider === "ollama"
          ? "Local Ollama"
          : primaryModel.provider === "ionos"
            ? "IONOS"
            : "OpenRouter";

    const backupSummary =
      openrouterFallbacks > 0
        ? ` and OpenRouter backup (${openrouterFallbacks} route${
            openrouterFallbacks === 1 ? "" : "s"
          })`
        : "";

    const totalFallbacks =
      ollamaFallbacks + ionosFallbacks + openrouterFallbacks;

    return {
      primaryModel,
      fallbackChain,
      complexity,
      reason:
        `Execution route selected: ${primaryProviderLabel} primary with ` +
        `${totalFallbacks} eligible fallback` +
        `${totalFallbacks === 1 ? "" : "s"}${backupSummary}.`,
    };
  }

  /**
   * Verify whether mock providers are allowed in current environment.
   * Mock providers are STRICTLY FORBIDDEN in production.
   */
  isMockAllowed(): boolean {
    const isProd = process.env.NODE_ENV === "production";
    if (isProd) {
      return false; // NEVER allow mocks in production
    }
    return process.env.USE_MOCK_PROVIDERS === "true" || process.env.ALLOW_MOCK_PROVIDERS === "true";
  }
}
