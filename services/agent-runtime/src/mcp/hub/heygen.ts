import { McpStdioClient, type McpServerConfig } from "../transport.js";
import { HubError, type RemoteClient, type RemoteTool } from "./http.js";
import type { HubConnection } from "./hub.js";

/** Logical provider identity in the Hub, NOT a public MCP HTTP endpoint. */
export const HEYGEN_HUB_ENDPOINT = "https://api.heygen.com";
export interface HeyGenHubConfig {
  tenantId: string;
  userId: string;
  agentId: string;
  /** Operator-controlled fixed launcher/SSH command. Never sourced from HTTP/model input. */
  command: string;
  args?: string[];
  cwd?: string;
}
export const HEYGEN_TOOL_NAMES = [
  "heygen_account_get",
  "heygen_voice_list",
  "heygen_voice_get",
  "heygen_avatar_list",
  "heygen_video_validate",
  "heygen_video_generate",
  "heygen_video_status",
  "heygen_video_retrieve",
] as const;

/** Reuses the existing stdio transport while preserving structured results in the native Hub. */
export function createHeyGenHubClient(
  connection: HubConnection,
  config: HeyGenHubConfig | undefined,
  enabled = false,
  factory: (config: McpServerConfig) => McpStdioClient = (c) => new McpStdioClient(c),
): RemoteClient {
  if (!enabled || !config) throw new HubError("HEYGEN_MCP_DISABLED");
  const fixed = structuredClone(config);
  if (
    connection.endpoint !== HEYGEN_HUB_ENDPOINT ||
    connection.scope !== "personal" ||
    connection.tenantId !== fixed.tenantId ||
    connection.ownerId !== fixed.userId ||
    connection.agents.length !== 1 ||
    connection.agents[0] !== fixed.agentId ||
    connection.credentialRef
  )
    throw new HubError("HEYGEN_CONNECTION_SCOPE_DENIED");
  if (
    !fixed.command.startsWith("/") ||
    fixed.command.includes("\0") ||
    (fixed.args !== undefined &&
      (!Array.isArray(fixed.args) ||
        fixed.args.some((a) => typeof a !== "string" || a.includes("\0"))))
  )
    throw new HubError("INVALID_HEYGEN_LAUNCHER");
  const client = factory({
    name: "orba-heygen",
    command: fixed.command,
    args: fixed.args,
    cwd: fixed.cwd,
    shell: false,
    requestTimeoutMs: 100000,
  });
  let connected = false;
  async function connect() {
    if (!connected) {
      await client.connect();
      connected = true;
    }
  }
  return {
    connect,
    async listTools() {
      await connect();
      const tools = await client.listTools();
      if (
        tools.some(
          (t) =>
            !HEYGEN_TOOL_NAMES.includes(t.name as (typeof HEYGEN_TOOL_NAMES)[number]) ||
            !t.inputSchema ||
            t.inputSchema.type !== "object",
        )
      )
        throw new HubError("UNEXPECTED_HEYGEN_TOOL");
      return tools as RemoteTool[];
    },
    async callTool(name, args) {
      if (!HEYGEN_TOOL_NAMES.includes(name as (typeof HEYGEN_TOOL_NAMES)[number]))
        throw new HubError("UNKNOWN_HEYGEN_TOOL");
      // The existing Hub also blocks billable tools. A model/user-supplied boolean is never approval.
      if (name === "heygen_video_generate")
        throw new HubError("HEYGEN_PROJECTS_APPROVAL_BINDING_REQUIRED");
      await connect();
      const result = await client.callTool(name, args);
      if (!result || !Array.isArray(result.content)) throw new HubError("INVALID_HEYGEN_RESULT");
      return { ...result };
    },
    async disconnect() {
      connected = false;
      await client.disconnect();
    },
  };
}
