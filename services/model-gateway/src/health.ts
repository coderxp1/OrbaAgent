import type { ProviderId } from "@orbaagent/shared";
import { MODEL_CATALOG, type ModelDefinition } from "./catalog.js";

export type ModelHealthStatus =
  | "AVAILABLE"
  | "RATE_LIMITED"
  | "AUTH_FAILED"
  | "TEMPORARILY_FAILED"
  | "UNAVAILABLE"
  | "DISABLED"
  | "UNKNOWN";

export interface ModelHealthRecord {
  modelId: string;
  provider: ProviderId;
  displayName: string;
  status: ModelHealthStatus;
  failureCount: number;
  lastFailureTime?: number;
  cooldownUntil?: number;
  lastSuccessTime?: number;
  lastErrorType?: string;
  latency?: number;
  rateLimitResetAt?: number;
}

export class ModelHealthTracker {
  private readonly records: Map<string, ModelHealthRecord> = new Map();
  private readonly defaultCooldownMs: number;

  constructor(defaultCooldownMs = 60000) {
    this.defaultCooldownMs = defaultCooldownMs;
    this.initializeFromCatalog();
  }

  private initializeFromCatalog(): void {
    for (const [id, def] of Object.entries(MODEL_CATALOG)) {
      this.records.set(id, {
        modelId: id,
        provider: def.provider,
        displayName: def.displayName,
        status: def.enabled ? "AVAILABLE" : "DISABLED",
        failureCount: 0,
      });
    }
  }

  public getRecord(modelId: string): ModelHealthRecord {
    let rec = this.records.get(modelId);
    if (!rec) {
      const def = MODEL_CATALOG[modelId];
      rec = {
        modelId,
        provider: def?.provider || (modelId.startsWith("openrouter") ? "openrouter" : "langdock"),
        displayName: def?.displayName || modelId,
        // A model that is not in the catalog has never been confirmed to exist and
        // must not be considered routable. Catalog entries keep their own status.
        status: def ? (def.enabled ? "AVAILABLE" : "DISABLED") : "UNKNOWN",
        failureCount: 0,
      };
      this.records.set(modelId, rec);
    }

    // Evaluate cooldown expiration automatically
    if (
      (rec.status === "RATE_LIMITED" ||
        rec.status === "TEMPORARILY_FAILED" ||
        rec.status === "UNAVAILABLE") &&
      rec.cooldownUntil &&
      Date.now() >= rec.cooldownUntil
    ) {
      rec.status = "AVAILABLE";
      rec.failureCount = 0;
      rec.cooldownUntil = undefined;
      rec.rateLimitResetAt = undefined;
    }

    return rec;
  }

  public isModelEligible(modelId: string): boolean {
    const rec = this.getRecord(modelId);
    return rec.status === "AVAILABLE";
  }

  public recordModelSuccess(modelId: string, latencyMs?: number): void {
    const rec = this.getRecord(modelId);
    rec.status = "AVAILABLE";
    rec.failureCount = 0;
    rec.cooldownUntil = undefined;
    rec.lastSuccessTime = Date.now();
    rec.latency = latencyMs;
    rec.lastErrorType = undefined;
  }

  public recordModelFailure(
    modelId: string,
    errorType: "RATE_LIMITED" | "TEMPORARILY_FAILED" | "AUTH_FAILED" | "UNAVAILABLE",
    retryAfterMs?: number,
    errorMessage?: string,
  ): void {
    const rec = this.getRecord(modelId);
    rec.failureCount += 1;
    rec.lastFailureTime = Date.now();
    rec.lastErrorType = errorMessage || errorType;

    if (errorType === "RATE_LIMITED") {
      rec.status = "RATE_LIMITED";
      // Use retry-after or bounded exponential backoff (min 15s, max 120s)
      const backoff = retryAfterMs || Math.min(15000 * 2 ** (rec.failureCount - 1), 120000);
      rec.cooldownUntil = Date.now() + backoff;
      rec.rateLimitResetAt = rec.cooldownUntil;
    } else if (errorType === "TEMPORARILY_FAILED") {
      rec.status = "TEMPORARILY_FAILED";
      const backoff = retryAfterMs || this.defaultCooldownMs;
      rec.cooldownUntil = Date.now() + backoff;
    } else if (errorType === "AUTH_FAILED") {
      rec.status = "AUTH_FAILED";
      rec.cooldownUntil = Date.now() + this.defaultCooldownMs;
    } else {
      rec.status = "UNAVAILABLE";
      rec.cooldownUntil = Date.now() + this.defaultCooldownMs;
    }
  }

  public clearProviderFailures(provider: ProviderId): void {
    for (const rec of this.records.values()) {
      if (rec.provider === provider) {
        rec.status = "AVAILABLE";
        rec.failureCount = 0;
        rec.cooldownUntil = undefined;
        rec.lastErrorType = undefined;
      }
    }
  }

  public getAllRecords(): ModelHealthRecord[] {
    const list: ModelHealthRecord[] = [];
    for (const id of Object.keys(MODEL_CATALOG)) {
      list.push(this.getRecord(id));
    }
    return list;
  }

  public resetAll(): void {
    this.records.clear();
    this.initializeFromCatalog();
  }
}

/**
 * Returns provider configuration/authentication status and eligible model counts without exposing secrets.
 * Performs lightweight auth checks against provider /models endpoint where available.
 */
export async function getProvidersAuthStatus() {
  const openrouterKey = process.env.ORBA_OPENROUTER_ENABLED === "true" &&
    (process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API);
  let ionosKey: string | undefined;
  try {
    const file = process.env.IONOS_API_KEY_FILE || process.env.IONOS_TOKEN_FILE;
    ionosKey = file ? (await import("node:fs/promises").then(fs => fs.readFile(file,"utf8"))).trim()
      : process.env.IONOS_API_TOKEN || process.env.IONOS_API_KEY || process.env.IONOS_TOKEN;
  } catch { /* an unreadable credential leaves the provider unconfigured */ }
  async function check(base: string, key: string | false | undefined) {
    if (!key) return "UNCONFIGURED";
    try {
      const response = await fetch(base.replace(/\/$/,"")+"/models", {
        headers:{Authorization:"Bearer "+key}, signal:AbortSignal.timeout(3000),
      });
      return response.ok ? "PASS" : response.status === 401 || response.status === 403 ? "FAIL" : "UNKNOWN";
    } catch { return "UNKNOWN"; }
  }
  const [ionosAuth,openrouterAuth] = await Promise.all([
    check(process.env.IONOS_BASE_URL || "https://openai.inference.de-txl.ionos.com/v1",ionosKey),
    check(process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",openrouterKey),
  ]);
  return {ionosConfigured:Boolean(ionosKey),ionosAuth,openrouterConfigured:Boolean(openrouterKey),openrouterAuth};
}
