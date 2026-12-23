import { HubError } from "./http.js";
import type { HubPrincipal } from "./hub.js";
import type { HubStore } from "./store.js";
import {
  langdockSpecialistUsage,
  reserveLangdockDispatch,
  settleLangdockDispatch,
} from "./langdock.js";
import {
  LANGDOCK_DELIVERY_JSON_SCHEMA,
  langdockDeliveryInstructions,
  parseLangdockDelivery,
  type LangdockDelivery,
} from "./langdock-delivery.js";
import type { LangdockAgentApiClient } from "./langdock-agent-api.js";

export interface LangdockSpecialistExecutionConfig {
  owner: { tenantId: string; userId: string };
  /** Role name -> Langdock agent ID. Roles are deployment configuration, never code. */
  agents: Readonly<Record<string, string>>;
  dailyTaskLimit: number;
  monthlyBudgetEuroCents: number;
  reservationEuroCents: number;
}

export interface LangdockSpecialistDelivery {
  runId: string;
  agentId: string;
  delivery: LangdockDelivery;
}

/**
 * Specialist execution through the Langdock agent API.
 *
 * Authorization and spending controls are REUSED from the MCP specialist in
 * langdock.ts, not re-implemented: this module calls the same
 * reserveLangdockDispatch / settleLangdockDispatch / langdockSpecialistUsage
 * functions, over the same store namespaces and key shapes. The atomic
 * reservation and the durable submission marker are therefore written before
 * transmission, a repeated traceId is refused across BOTH transports, the
 * daily/monthly counters are shared, and an ambiguous outcome (transport
 * failure, unparseable or contract-violating result, abort after dispatch)
 * is settled "unverified" and never resubmitted automatically. The only new
 * surface here is the transport (agent API with structured output instead of
 * MCP ask_agent plain text) and the delivery contract validation.
 */
/** Shape-only summary of a specialist result for diagnostics: key
 * names, value kinds and lengths. Never includes content, so it is
 * safe to log next to a rejected delivery. */
export function langdockDeliveryShape(value: unknown): unknown {
  if (typeof value === "string") return { kind: "string", length: value.length };
  if (Array.isArray(value)) return { kind: "array", length: value.length };
  if (typeof value !== "object" || value === null) return { kind: typeof value };
  const fields: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(entry)) fields[key] = { kind: "array", length: entry.length };
    else if (typeof entry === "string") fields[key] = { kind: "string", length: entry.length };
    else if (typeof entry === "object" && entry !== null)
      fields[key] = { kind: "object", keys: Object.keys(entry as Record<string, unknown>).slice(0, 8) };
    else fields[key] = { kind: typeof entry };
  }
  return { kind: "object", fields };
}

export function createLangdockSpecialistExecution(
  config: LangdockSpecialistExecutionConfig,
  store: Pick<HubStore, "get" | "put" | "transaction">,
  client: LangdockAgentApiClient,
) {
  const { owner, dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents } =
    structuredClone({
      owner: config.owner,
      dailyTaskLimit: config.dailyTaskLimit,
      monthlyBudgetEuroCents: config.monthlyBudgetEuroCents,
      reservationEuroCents: config.reservationEuroCents,
    });
  const agents: Readonly<Record<string, string>> = Object.freeze({ ...config.agents });
  if (
    !owner?.tenantId || !owner.userId ||
    !Object.keys(agents).length ||
    !Object.entries(agents).every(([role, id]) =>
      /^[a-z][a-z0-9-]{0,63}$/.test(role) && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
    ![dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents].every(Number.isSafeInteger) ||
    dailyTaskLimit < 1 || reservationEuroCents < 1 || monthlyBudgetEuroCents < 0 ||
    reservationEuroCents > monthlyBudgetEuroCents
  )
    throw new HubError("INVALID_LANGDOCK_SPECIALIST_CONFIGURATION");

  let busy = false;
  function authorize(principal: HubPrincipal) {
    if (principal.tenantId !== owner.tenantId || principal.userId !== owner.userId)
      throw new HubError("LANGDOCK_SPECIALIST_ACCESS_DENIED");
  }

  return {
    roles(principal: HubPrincipal) {
      authorize(principal);
      return Object.keys(agents);
    },
    usage(principal: HubPrincipal) {
      authorize(principal);
      return langdockSpecialistUsage(store, owner, { dailyTaskLimit, monthlyBudgetEuroCents });
    },
    async deliver(
      principal: HubPrincipal,
      input: { role: string; traceId: string; task: string; assetsOnly?: boolean; signal?: AbortSignal },
    ): Promise<LangdockSpecialistDelivery> {
      authorize(principal);
      const agentId = agents[input.role];
      if (!agentId) throw new HubError("LANGDOCK_SPECIALIST_ROLE_UNCONFIGURED");
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.traceId) ||
          !input.task.trim() || Buffer.byteLength(input.task) > 12_000)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      if (busy) throw new HubError("LANGDOCK_SPECIALIST_BUSY");
      busy = true;
      try {
        input.signal?.throwIfAborted();
        const audit = reserveLangdockDispatch(store, {
          owner, agentId, traceId: input.traceId, specialist: "langdock-agent-api",
          transport: "agent-api", dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents,
        });
        try {
          const brief = input.task + "\n\n" + langdockDeliveryInstructions(Boolean(input.assetsOnly));
          const raw = await client.run({
            agentId,
            brief,
            outputSchema: LANGDOCK_DELIVERY_JSON_SCHEMA,
            // The visual agent works against Langdock's edge timeout
            // (HTTP 524 at ~125 s on staging): fewer steps keep a
            // single-photograph call inside the provider window.
            maxSteps: input.assetsOnly ? 8 : 12,
            signal: input.signal,
          });
          input.signal?.throwIfAborted();
          let delivery;
          try {
            delivery = parseLangdockDelivery(raw, { assetsOnly: input.assetsOnly });
          } catch (parseError) {
            // Shape-only diagnostics (keys, types, lengths — never
            // content): a rejected delivery otherwise leaves no way
            // to tell a contract violation from a transport artifact.
            // Live evidence (2026-12-08): the first streamed visual
            // deliveries parsed as structured values but violated
            // the delivery contract (LANGDOCK_DELIVERY_INVALID).
            console.warn(`[Specialist] delivery rejected: ${parseError instanceof HubError ? parseError.code : "UNKNOWN"} shape=${JSON.stringify(langdockDeliveryShape(raw))}`);
            throw parseError;
          }
          settleLangdockDispatch(store, audit, { status: "completed" });
          return { runId: audit.runId, agentId, delivery };
        } catch (error) {
          const code = error instanceof HubError ? error.code : "LANGDOCK_SPECIALIST_UNAVAILABLE";
          settleLangdockDispatch(store, audit, { status: "unverified", code });
          throw new HubError(code);
        }
      } finally {
        busy = false;
      }
    },
  };
}
