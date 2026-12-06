import { randomUUID } from "node:crypto";
import { HubError, type RemoteClient } from "./http.js";
import type { HubPrincipal } from "./hub.js";
import type { HubStore } from "./store.js";
import { mcpAgentDiscovery, type AgentDiscovery } from "./langdock-discovery.js";

export const LANGDOCK_ENDPOINT = "https://api.langdock.com/mcp";
export const CREATIVE_DIRECTOR = {
  id: "orba-creative-director",
  name: "Orba Creative Director",
} as const;

export interface LangdockSpecialistConfig {
  owner: { tenantId: string; userId: string };
  agentId: string;
  agentName?: string;
  mode: "discovery" | "invoke";
  dailyTaskLimit: number;
  monthlyBudgetEuroCents: number;
  reservationEuroCents: number;
}

const usageNamespace = "langdock-specialist-usage";
const auditNamespace = "langdock-specialist-audit";

export function createLangdockSpecialist(
  config: LangdockSpecialistConfig,
  store: Pick<HubStore, "get" | "put" | "transaction">,
  newClient: () => RemoteClient,
  discovery: AgentDiscovery = mcpAgentDiscovery(newClient),
) {
  const { owner, agentId, agentName = CREATIVE_DIRECTOR.name, mode, dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents } =
    structuredClone(config);
  if (!owner?.tenantId || !owner.userId || !/^[a-zA-Z0-9_-]{1,128}$/.test(agentId) ||
      typeof agentName !== "string" || !agentName.trim() || agentName.length > 160 ||
      !["discovery", "invoke"].includes(mode) ||
      ![dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents].every(Number.isSafeInteger) ||
      dailyTaskLimit < 1 || reservationEuroCents < 1 || monthlyBudgetEuroCents < 0 ||
      (mode === "invoke" && reservationEuroCents > monthlyBudgetEuroCents))
    throw new HubError("INVALID_LANGDOCK_SPECIALIST_CONFIGURATION");

  let busy = false;
  function authorize(principal: HubPrincipal) {
    if (principal.tenantId !== owner.tenantId || principal.userId !== owner.userId)
      throw new HubError("LANGDOCK_SPECIALIST_ACCESS_DENIED");
  }

  return {
    descriptor: { ...CREATIVE_DIRECTOR, provider: "langdock" as const },
    usage(principal: HubPrincipal) {
      authorize(principal);
      const utc = new Date().toISOString();
      return {
        dailyAttempts: store.get<number>(usageNamespace, JSON.stringify([owner.tenantId, utc.slice(0, 10)])) ?? 0,
        monthlyReservedEuroCents: store.get<number>(usageNamespace, JSON.stringify([owner.tenantId, utc.slice(0, 7)])) ?? 0,
        dailyTaskLimit,
        monthlyBudgetEuroCents,
      };
    },
    async discover(principal: HubPrincipal) {
      authorize(principal);
      const result = await discovery.verify({agentId,agentName});
      return { specialist: { ...CREATIVE_DIRECTOR, name:agentName }, transportAvailable:true as const, ...result };
    },
    async invoke(principal: HubPrincipal, input: { traceId: string; brief: string }) {
      authorize(principal);
      if (mode !== "invoke") throw new HubError("LANGDOCK_INVOCATION_DISABLED");
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.traceId) ||
          !input.brief.trim() || Buffer.byteLength(input.brief) > 12_000)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      if (busy) throw new HubError("LANGDOCK_SPECIALIST_BUSY");
      busy = true;
      const runId = randomUUID();
      const started = Date.now();
      const utc = new Date(started).toISOString();
      const dayKey = JSON.stringify([owner.tenantId, utc.slice(0, 10)]);
      const monthKey = JSON.stringify([owner.tenantId, utc.slice(0, 7)]);
      const audit = {
        ...owner, runId, traceId: input.traceId, started, specialist: CREATIVE_DIRECTOR.id,
        provider: "langdock", reservedEuroCents: reservationEuroCents,
      };
      try {
        store.transaction(() => {
          const attempts = store.get<number>(usageNamespace, dayKey) ?? 0;
          const reserved = store.get<number>(usageNamespace, monthKey) ?? 0;
          if (attempts >= dailyTaskLimit || reservationEuroCents > monthlyBudgetEuroCents - reserved)
            throw new HubError("LANGDOCK_SPECIALIST_BUDGET_LIMIT");
          store.put(usageNamespace, dayKey, attempts + 1);
          store.put(usageNamespace, monthKey, reserved + reservationEuroCents);
          store.put(auditNamespace, runId, { ...audit, status: "dispatched" });
        });
        try {
          const client = newClient();
          try {
            // An independent MCP session per task. Orba owns the conversation and sends
            // only the approved task brief. Upstream history and remote tools stay disabled.
            const result = await client.callTool("ask_agent", { agentId, prompt: input.brief });
            if (result.isError) throw new HubError("LANGDOCK_SPECIALIST_REMOTE_ERROR");
            const text = result.content
              .filter(block => block.type === "text" && typeof block.text === "string")
              .map(block => block.text as string).join("\n");
            if (!text.trim() || Buffer.byteLength(text) > 48_000)
              throw new HubError("LANGDOCK_SPECIALIST_INVALID_RESULT");
            store.put(auditNamespace, runId, { ...audit, finished: Date.now(), status: "completed" });
            return { runId, text };
          } finally {
            await client.disconnect();
          }
        } catch (error) {
          const code = error instanceof HubError ? error.code : "LANGDOCK_SPECIALIST_UNAVAILABLE";
          store.put(auditNamespace, runId, { ...audit, finished: Date.now(), status: "unverified", code });
          throw new HubError(code);
        }
      } finally {
        busy = false;
      }
    },
  };
}
