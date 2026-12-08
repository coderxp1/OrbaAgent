import { HubError, type RemoteClient } from "./http.js";

export interface ConfiguredAgent {
  agentId: string;
  agentName: string;
}

export interface AgentDiscovery {
  verify(agent: ConfiguredAgent): Promise<{ enabled: boolean | null }>;
}

export function mcpAgentDiscovery(newClient: () => RemoteClient): AgentDiscovery {
  return {
    async verify({agentId,agentName}) {
      const client = newClient();
      try {
        const tools = await client.listTools();
        if (!tools.some(tool => tool.name === "ask_agent"))
          throw new HubError("LANGDOCK_ASK_AGENT_UNAVAILABLE");
        const search = tools.find(tool => tool.name === "find_agent");
        const properties = search?.inputSchema.properties;
        if (!properties || typeof properties !== "object" || Array.isArray(properties))
          throw new HubError("LANGDOCK_AGENT_LOOKUP_UNAVAILABLE");
        const fields = Object.entries(properties).filter(([,value]) => value?.type === "string");
        if (fields.length !== 1)
          throw new HubError("LANGDOCK_AGENT_LOOKUP_SCHEMA_UNAVAILABLE");
        const result = await client.callTool("find_agent",{ [fields[0][0]]:agentName });
        if (result.isError) throw new HubError("LANGDOCK_AGENT_LOOKUP_FAILED");
        const candidates: unknown[] = [result.structuredContent];
        for (const block of result.content) {
          if (block.type !== "text" || typeof block.text !== "string") continue;
          try { candidates.push(JSON.parse(block.text)); }
          catch {
            // MCP servers can return a human-readable match rather than structured content.
            const ids: readonly string[] = block.text.match(/[a-zA-Z0-9_-]+/g) ?? [];
            if (ids.includes(agentId)) return {enabled:null};
          }
        }
        if (!candidates.some(value => hasAgentId(value,agentId)))
          throw new HubError("LANGDOCK_CONFIGURED_AGENT_UNVERIFIED");
        return {enabled:null};
      } finally { await client.disconnect(); }
    },
  };
}

function hasAgentId(value: unknown, id: string, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => hasAgentId(item,id,depth+1));
  return Object.entries(value).some(([key,entry]) =>
    (["agentId","id"].includes(key) && entry===id) || hasAgentId(entry,id,depth+1));
}

export function httpAgentDiscovery(read: (agentId: string) => Promise<unknown>): AgentDiscovery {
  return {
    async verify({agentId}) {
      const result = await read(agentId);
      if (!hasAgentId(result,agentId)) throw new HubError("LANGDOCK_CONFIGURED_AGENT_UNVERIFIED");
      const record = result as { agent?: { disabled?: unknown }; disabled?: unknown };
      const disabled = record.agent?.disabled ?? record.disabled;
      return {enabled:typeof disabled === "boolean" ? !disabled : null};
    },
  };
}

/** Read-only fallback. Agent invocation stays on the explicitly selected execution path. */
export async function readLangdockAgent(agentId: string, authorization: string) {
  const url = new URL("https://api.langdock.com/agent/v1/get");
  url.searchParams.set("agentId",agentId);
  return readAgentApi(url, authorization);
}

async function readAgentApi(url: URL, authorization: string) {
  const response = await fetch(url,{
    headers:{ Authorization:authorization, Accept:"application/json" },
    redirect:"error", cache:"no-store", signal:AbortSignal.timeout(15_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403 || response.status === 404)
      throw new HubError("LANGDOCK_CONFIGURED_AGENT_UNVERIFIED");
    throw new HubError(`LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 256_000) {
        await reader.cancel();
        throw new HubError("LANGDOCK_AGENT_METADATA_TOO_LARGE");
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { reader.releaseLock(); }
}

export interface LangdockAgentSummary {
  id: string;
  name: string;
  description: string;
  model: string | null;
  upstreamEnabled: boolean | null;
}

export async function listLangdockAgents(authorization: string): Promise<LangdockAgentSummary[]> {
  const agents = new Map<string, LangdockAgentSummary>();
  const cursors = new Set<string>();
  const url = new URL("https://api.langdock.com/agent/v1/list");
  for (let page = 0; page < 20; page++) {
    const result = await readAgentApi(url, authorization) as {
      agents?: Record<string, unknown>[];
      nextCursor?: string;
    };
    if (!Array.isArray(result?.agents)) throw new HubError("LANGDOCK_INVALID_AGENT_LIST");
    for (const row of result.agents) {
      if (!row || typeof row.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id) ||
          typeof row.name !== "string" || !row.name.trim())
        throw new HubError("LANGDOCK_INVALID_AGENT_LIST");
      agents.set(row.id,{
        id:row.id, name:row.name.slice(0,160),
        description:typeof row.description==="string" ? row.description.slice(0,2048) : "",
        model:typeof row.model==="string" ? row.model.slice(0,160) : null,
        upstreamEnabled:typeof row.disabled==="boolean" ? !row.disabled : null,
      });
    }
    if (!result.nextCursor) return [...agents.values()];
    if (typeof result.nextCursor !== "string" || result.nextCursor.length > 128 || cursors.has(result.nextCursor))
      throw new HubError("LANGDOCK_INVALID_AGENT_CURSOR");
    cursors.add(result.nextCursor);
    url.searchParams.set("cursor",result.nextCursor);
  }
  throw new HubError("LANGDOCK_AGENT_LIST_TOO_LARGE");
}
