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
