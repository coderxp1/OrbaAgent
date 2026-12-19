import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  createPublicHttpsPost,
  listLangdockAgents,
  mcpAgentDiscovery,
  StreamableMcpClient,
} from "@orbaagent/agent-runtime";

const endpoint = "https://api.langdock.com/mcp";
const agentName = "Orba Video Studio";

/**
 * The one approved read-only status agent ("Orba Video Studio Status"),
 * pinned 2026-12-06. Status reads may address this agent and no other; the
 * environment variable ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID must match it
 * exactly (see langdock-video-status.ts). Its published toolset enables
 * only the HeyGen "Get video agent session" and "Get video" actions — the
 * other 151 HeyGen tools are disabled — as verified in the Langdock UI on
 * 2026-12-06. The Langdock API does not expose agent toolsets, so that UI
 * verification is a deployment gate; the check below can only confirm the
 * pinned agent is discoverable and enabled through the workspace
 * credential, not which tools it carries.
 */
export const langdockVideoStatusAgentPinnedId = "26870b8b-b90f-4ee8-8f07-de84205d899c";
export const langdockVideoStatusAgentName = "Orba Video Studio Status";

export async function langdockVideoAuthorization() {
  const path = process.env.ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE;
  if (!path || !isAbsolute(path)) throw new Error("Pilot key unavailable");
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW);
  let key: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid!==process.getuid?.() || (stat.mode & 0o777)!==0o400 || stat.size>4096)
      throw new Error("Pilot key permissions are invalid");
    key = (await file.readFile({encoding:"utf8"})).trim();
    if (!/^[!-~]{10,4096}$/.test(key)) throw new Error("Pilot key format is invalid");
  } finally { await file.close(); }

  return "Bearer " + key;
}

export async function checkLangdockVideoPilot() {
  const authorization = await langdockVideoAuthorization();
  const matches = (await listLangdockAgents(authorization)).filter(agent => agent.name === agentName);
  const [specialist] = matches;
  if (matches.length !== 1 || specialist.upstreamEnabled !== true)
    throw new Error("Orba Video Studio is unavailable");

  const discovery = mcpAgentDiscovery(() => new StreamableMcpClient(
    endpoint,
    createPublicHttpsPost([endpoint], 6000, 128000),
    async () => ({ Authorization: authorization }),
  ));
  await discovery.verify({ agentId: specialist.id, agentName });
}

export interface LangdockAgentSummary {
  id: string;
  name: string;
  upstreamEnabled?: boolean;
}

export interface LangdockStatusAgentCheckDeps {
  listAgents?: (authorization: string) => Promise<LangdockAgentSummary[]>;
  verify?: (agentId: string, agentName: string) => Promise<void>;
}

/**
 * Preflight for the status path, mirroring checkLangdockVideoPilot's
 * discovery pattern: the PINNED status agent must be discoverable through
 * the workspace credential, unique, and enabled, and must answer MCP agent
 * discovery. This proves reachability of the approved agent only — the
 * read-only toolset itself is not API-visible and remains gated on the
 * Langdock UI verification recorded at the pinned constant above.
 */
export async function checkLangdockVideoStatusAgent(deps: LangdockStatusAgentCheckDeps = {}) {
  const authorization = await langdockVideoAuthorization();
  const listAgents = deps.listAgents ?? (async (auth: string) => listLangdockAgents(auth));
  const matches = (await listAgents(authorization)).filter(
    agent => agent.id === langdockVideoStatusAgentPinnedId,
  );
  const [agent] = matches;
  if (matches.length !== 1 || agent.upstreamEnabled !== true)
    throw new Error("The pinned Orba Video Studio Status agent is unavailable");
  const verify = deps.verify ?? (async (agentId: string, name: string) => {
    const discovery = mcpAgentDiscovery(() => new StreamableMcpClient(
      endpoint,
      createPublicHttpsPost([endpoint], 6000, 128000),
      async () => ({ Authorization: authorization }),
    ));
    await discovery.verify({ agentId, agentName: name });
  });
  await verify(agent.id, agent.name);
  return agent;
}
