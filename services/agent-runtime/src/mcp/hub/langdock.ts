import { randomUUID } from "node:crypto";
import { HubError, type RemoteClient } from "./http.js";
import type { HubPrincipal } from "./hub.js";
import type { HubStore } from "./store.js";
import { mcpAgentDiscovery, type AgentDiscovery, type LangdockAgentSummary } from "./langdock-discovery.js";

export const LANGDOCK_ENDPOINT = "https://api.langdock.com/mcp";
export const CREATIVE_DIRECTOR = {
  id: "orba-creative-director",
  name: "Orba Creative Director",
} as const;

export interface LangdockSpecialistConfig {
  owner: { tenantId: string; userId: string };
  agentId?: string;
  agentName?: string;
  mode: "discovery" | "invoke";
  dailyTaskLimit: number;
  monthlyBudgetEuroCents: number;
  reservationEuroCents: number;
}

const usageNamespace = "langdock-specialist-usage";
const auditNamespace = "langdock-specialist-audit";
const submissionNamespace = "langdock-specialist-submission";

export interface LangdockDispatchAudit {
  tenantId: string;
  userId: string;
  runId: string;
  traceId: string;
  started: number;
  specialist: string;
  provider: string;
  reservedEuroCents: number;
  agentId?: string;
  transport?: string;
}

/**
 * The single spending-control ledger for every Langdock specialist transport
 * (MCP ask_agent in this module and the agent-API execution path in
 * langdock-execution.ts). The reservation is one atomic store transaction:
 * the durable submission marker for (tenant, user, agent, traceId) is written
 * before any network call, the daily attempt counter and the monthly budget
 * reservation are consumed in the same transaction, and a repeated traceId is
 * refused with LANGDOCK_SPECIALIST_ALREADY_DISPATCHED. A dispatch whose
 * outcome cannot be verified is settled as "unverified" and is never
 * resubmitted automatically. Both transports share the same store namespaces
 * and key shapes, so one budget and one never-resubmit ledger cover all
 * specialist spending regardless of which transport carried the call.
 */
export function reserveLangdockDispatch(
  store: Pick<HubStore, "get" | "put" | "transaction">,
  input: {
    owner: { tenantId: string; userId: string };
    agentId: string;
    traceId: string;
    specialist: string;
    transport?: string;
    dailyTaskLimit: number;
    monthlyBudgetEuroCents: number;
    reservationEuroCents: number;
  },
): LangdockDispatchAudit {
  const runId = randomUUID();
  const started = Date.now();
  const utc = new Date(started).toISOString();
  const dayKey = JSON.stringify([input.owner.tenantId, utc.slice(0, 10)]);
  const monthKey = JSON.stringify([input.owner.tenantId, utc.slice(0, 7)]);
  const submissionKey = JSON.stringify([input.owner.tenantId, input.owner.userId, input.agentId, input.traceId]);
  const audit: LangdockDispatchAudit = {
    ...input.owner,
    runId,
    traceId: input.traceId,
    started,
    specialist: input.specialist,
    provider: "langdock",
    reservedEuroCents: input.reservationEuroCents,
    ...(input.transport ? { agentId: input.agentId, transport: input.transport } : {}),
  };
  store.transaction(() => {
    if (store.get<string>(submissionNamespace, submissionKey))
      throw new HubError("LANGDOCK_SPECIALIST_ALREADY_DISPATCHED");
    const attempts = store.get<number>(usageNamespace, dayKey) ?? 0;
    const reserved = store.get<number>(usageNamespace, monthKey) ?? 0;
    if (attempts >= input.dailyTaskLimit || input.reservationEuroCents > input.monthlyBudgetEuroCents - reserved)
      throw new HubError("LANGDOCK_SPECIALIST_BUDGET_LIMIT");
    store.put(usageNamespace, dayKey, attempts + 1);
    store.put(usageNamespace, monthKey, reserved + input.reservationEuroCents);
    store.put(auditNamespace, runId, { ...audit, status: "dispatched" });
    store.put(submissionNamespace, submissionKey, runId);
  });
  return audit;
}

export function settleLangdockDispatch(
  store: Pick<HubStore, "get" | "put" | "transaction">,
  audit: LangdockDispatchAudit,
  outcome: { status: "completed" } | { status: "unverified"; code: string },
): void {
  store.put(auditNamespace, audit.runId, outcome.status === "completed"
    ? { ...audit, finished: Date.now(), status: "completed" }
    : { ...audit, finished: Date.now(), status: "unverified", code: outcome.code });
}

export function langdockSpecialistUsage(
  store: Pick<HubStore, "get" | "put" | "transaction">,
  owner: { tenantId: string },
  limits: { dailyTaskLimit: number; monthlyBudgetEuroCents: number },
) {
  const utc = new Date().toISOString();
  return {
    dailyAttempts: store.get<number>(usageNamespace, JSON.stringify([owner.tenantId, utc.slice(0, 10)])) ?? 0,
    monthlyReservedEuroCents: store.get<number>(usageNamespace, JSON.stringify([owner.tenantId, utc.slice(0, 7)])) ?? 0,
    dailyTaskLimit: limits.dailyTaskLimit,
    monthlyBudgetEuroCents: limits.monthlyBudgetEuroCents,
  };
}

export function createLangdockSpecialist(
  config: LangdockSpecialistConfig,
  store: Pick<HubStore, "get" | "put" | "transaction">,
  newClient: () => RemoteClient,
  discovery: AgentDiscovery = mcpAgentDiscovery(newClient),
  listInventory?: () => Promise<LangdockAgentSummary[]>,
) {
  const { owner, agentId, agentName, mode, dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents } =
    structuredClone(config);
  if (!owner?.tenantId || !owner.userId ||
      (agentId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(agentId)) ||
      (mode === "invoke" && !agentId) ||
      (agentName !== undefined && (typeof agentName !== "string" || !agentName.trim() || agentName.length > 160)) ||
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

  const catalogNamespace = "langdock-specialist-catalog";
  const catalogKey = JSON.stringify([owner.tenantId,owner.userId]);
  const preferenceKey = (id: string) => JSON.stringify([owner.tenantId,owner.userId,id]);
  function catalog() {
    const snapshot = store.get<{ discoveredAt:number; agents:LangdockAgentSummary[] }>(catalogNamespace,catalogKey);
    return {
      discoveredAt:snapshot?.discoveredAt ?? null,
      agents:(snapshot?.agents ?? []).map(agent => {
        const preference = store.get<{ selected:boolean; enabled:boolean }>(catalogNamespace,preferenceKey(agent.id));
        return { ...agent, selected:preference?.selected ?? false,
          enabled:agent.upstreamEnabled===true && (preference?.selected ?? false) && (preference?.enabled ?? false) };
      }),
    };
  }

  return {
    catalog(principal: HubPrincipal) {
      authorize(principal);
      return catalog();
    },
    async refreshCatalog(principal: HubPrincipal) {
      authorize(principal);
      if (!listInventory) throw new HubError("LANGDOCK_AGENT_LIST_UNAVAILABLE");
      if (busy) throw new HubError("LANGDOCK_SPECIALIST_BUSY");
      busy = true;
      try {
        const client = newClient();
        try {
          const tools = await client.listTools();
          if (!tools.some(tool => tool.name==="find_agent") || !tools.some(tool => tool.name==="ask_agent"))
            throw new HubError("LANGDOCK_AGENT_LOOKUP_UNAVAILABLE");
        } finally { await client.disconnect(); }
        const agents = await listInventory();
        store.transaction(() => {
          const enabledIds = new Set(agents.filter(agent => agent.upstreamEnabled===true).map(agent => agent.id));
          for (const previous of catalog().agents) {
            if (!enabledIds.has(previous.id) && previous.enabled)
              store.put(catalogNamespace,preferenceKey(previous.id),{selected:previous.selected,enabled:false});
          }
          store.put(catalogNamespace,catalogKey,{ discoveredAt:Date.now(), agents });
        });
        return catalog();
      } finally { busy = false; }
    },
    updateCatalog(principal: HubPrincipal, input: { id:string; selected:boolean; enabled:boolean }) {
      authorize(principal);
      const agent = catalog().agents.find(candidate => candidate.id===input.id);
      if (!agent || (input.enabled && (!input.selected || agent.upstreamEnabled!==true)))
        throw new HubError("LANGDOCK_AGENT_SELECTION_DENIED");
      store.put(catalogNamespace,preferenceKey(input.id),{selected:input.selected,enabled:input.enabled});
      return catalog();
    },
    descriptor: { ...CREATIVE_DIRECTOR, provider: "langdock" as const },
    usage(principal: HubPrincipal) {
      authorize(principal);
      return langdockSpecialistUsage(store, owner, { dailyTaskLimit, monthlyBudgetEuroCents });
    },
    async discover(principal: HubPrincipal) {
      authorize(principal);
      if (!agentId || !agentName) throw new HubError("LANGDOCK_CONFIGURED_AGENT_UNVERIFIED");
      const result = await discovery.verify({agentId,agentName});
      return { specialist: { ...CREATIVE_DIRECTOR, name:agentName }, transportAvailable:true as const, ...result };
    },
    async invoke(principal: HubPrincipal, input: { traceId: string; brief: string }) {
      authorize(principal);
      if (mode !== "invoke" || !agentId) throw new HubError("LANGDOCK_INVOCATION_DISABLED");
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(input.traceId) ||
          !input.brief.trim() || Buffer.byteLength(input.brief) > 12_000)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      if (busy) throw new HubError("LANGDOCK_SPECIALIST_BUSY");
      busy = true;
      try {
        const audit = reserveLangdockDispatch(store, {
          owner, agentId, traceId: input.traceId, specialist: CREATIVE_DIRECTOR.id,
          dailyTaskLimit, monthlyBudgetEuroCents, reservationEuroCents,
        });
        const runId = audit.runId;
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
            settleLangdockDispatch(store, audit, { status: "completed" });
            return { runId, text };
          } finally {
            await client.disconnect();
          }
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
