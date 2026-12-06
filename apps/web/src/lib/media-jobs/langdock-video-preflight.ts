import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createPublicHttpsPost, StreamableMcpClient } from "@orbaagent/agent-runtime";

const endpoint = "https://api.langdock.com/mcp";
const agentId = "bfda6b37-4f0a-4deb-86a8-c549c86fc09f";

export async function checkLangdockVideoPilot() {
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

  const client = new StreamableMcpClient(endpoint,createPublicHttpsPost([endpoint],6000,128000),
    async () => ({Authorization:"Bearer "+key}));
  try {
    const tools = await client.listTools();
    if (!tools.some(tool => tool.name==="ask_agent") || !tools.some(tool => tool.name==="find_agent"))
      throw new Error("Required Langdock MCP tools are unavailable");
    const url = new URL("https://api.langdock.com/agent/v1/get");
    url.searchParams.set("agentId",agentId);
    const response = await fetch(url,{headers:{Authorization:"Bearer "+key},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(6000)});
    if (!response.ok) throw new Error("Pilot agent metadata is unavailable");
    const metadata = (await response.json()).agent;
    if (metadata?.id!==agentId || metadata.disabled!==false)
      throw new Error("Elite Execution Agent is unavailable");
  } finally { await client.disconnect(); }
}
