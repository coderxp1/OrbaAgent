import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { StreamableMcpClient, createPublicHttpsPost } from "@orbaagent/agent-runtime";

/**
 * Direct, read-only HeyGen status client for the video pilot.
 *
 * Enforcement is in code, not in prompt wording. This module is the only
 * HeyGen MCP caller in the status path, and it can invoke exactly two tools:
 * `get_video_agent_session` and `get_video`. The allowlist is checked before
 * a transport is even constructed, so any other tool name throws before any
 * network call; the wrapper exposes no generic tool-call escape hatch, and
 * after connecting it also verifies the requested read tool is actually
 * advertised by the server before calling it. Creation tools
 * (`create_video_agent`, avatar/video generation, asset upload, …) exist on
 * the server but are unreachable from here, so the status path cannot spend
 * HeyGen credits no matter what a job record or a provider reply contains.
 *
 * Why not the agent-runtime hub client: `createHeyGenHubClient` wraps a
 * locally launched stdio HeyGen server whose tools are the avatar-video
 * surface (`heygen_video_status`, `heygen_video_retrieve`, …) — it has no
 * Video Agent session tool, so it cannot read the pilot's session IDs at
 * all. The hub's remote-endpoint guard in `McpHub` does cover this endpoint,
 * but invoking through it requires the separately provisioned hub runtime
 * (operator hub config, encrypted connection store, vault OAuth credential,
 * per-tool administrator approvals, an agent-run binding, a daily call cap),
 * none of which exists in the pilot's key-file deployment. This module is
 * the strongest enforcement available in the media-jobs layer itself.
 *
 * The credential comes only from the protected key file named by
 * ORBA_HEYGEN_STATUS_KEY_FILE, held to the same standard as the pilot's
 * Langdock key file (absolute path, no symlink, regular file owned by the
 * process uid, mode exactly 0400, bounded size). It is never logged and
 * never read from a plain environment value.
 */

export const HEYGEN_MCP_ENDPOINT = "https://mcp.heygen.com/mcp/v1";

/** The complete callable tool set of the status path. Nothing else exists. */
export const HEYGEN_STATUS_TOOL_NAMES = ["get_video_agent_session", "get_video"] as const;
export type HeyGenStatusToolName = (typeof HEYGEN_STATUS_TOOL_NAMES)[number];

export class HeyGenStatusError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HeyGenStatusError";
  }
}

export interface HeyGenToolResult {
  isError?: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
}

/** The slice of an MCP client the status path uses. Injectable for tests. */
export interface HeyGenStatusTransport {
  listTools(): Promise<Array<{ name: string }>>;
  callTool(name: string, args: Record<string, unknown>): Promise<HeyGenToolResult>;
  disconnect(): Promise<void>;
}

export type HeyGenStatusTransportFactory = () => Promise<HeyGenStatusTransport>;

/** Read the HeyGen credential from its protected key file; never logged. */
export async function heygenStatusAuthorization(): Promise<string> {
  const path = process.env.ORBA_HEYGEN_STATUS_KEY_FILE;
  if (!path || !isAbsolute(path)) throw new Error("HeyGen status key unavailable");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let key: string;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o400 ||
      stat.size > 4096
    )
      throw new Error("HeyGen status key permissions are invalid");
    key = (await file.readFile({ encoding: "utf8" })).trim();
    if (!/^[!-~]{10,4096}$/.test(key)) throw new Error("HeyGen status key format is invalid");
  } finally {
    await file.close();
  }
  return `Bearer ${key}`;
}

export const createHeyGenStatusTransport: HeyGenStatusTransportFactory = async () => {
  const authorization = await heygenStatusAuthorization();
  return new StreamableMcpClient(
    HEYGEN_MCP_ENDPOINT,
    createPublicHttpsPost([HEYGEN_MCP_ENDPOINT], 100_000, 256_000),
    async () => ({ Authorization: authorization }),
  );
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function redact(text: string): string {
  return text
    .slice(0, 1600)
    .replace(/https?:\/\/\S+|(?:bearer|api[_ -]?key|token)\s*[:=]?\s*\S+/gi, "[redacted]");
}

function parseTextPayload(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(
      text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""),
    );
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Throw the provider's own failure, with its code, when the payload reports one. */
function providerFailure(record: Record<string, unknown>, replyText: string): void {
  const code = typeof record.error_code === "string" ? record.error_code : undefined;
  const message = typeof record.error_message === "string" ? record.error_message : undefined;
  if (!code && !message) return;
  throw new HeyGenStatusError(
    code && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : "PROVIDER_ERROR",
    redact(message ?? replyText) || "The video provider reported an error.",
  );
}

/**
 * Extract the provider record from a tool result. The result is untrusted
 * evidence: structured content wins, otherwise the text content must parse
 * as one JSON object; a `data` envelope is unwrapped. Provider failures
 * surface with the provider's code; anything else ambiguous throws.
 */
function toolRecord(result: HeyGenToolResult, failureCode: string): Record<string, unknown> {
  const text = result.content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n");
  const payload = isRecord(result.structuredContent)
    ? result.structuredContent
    : parseTextPayload(text);
  if (result.isError) {
    if (payload) providerFailure(payload, text);
    throw new HeyGenStatusError(failureCode, redact(text) || "The HeyGen status lookup failed.");
  }
  if (!payload)
    throw new HeyGenStatusError(
      "HEYGEN_STATUS_UNVERIFIED",
      "HeyGen returned no verifiable status object.",
    );
  const record = isRecord(payload.data) ? { ...payload, ...payload.data } : payload;
  providerFailure(record, text);
  return record;
}

export interface HeyGenStatusClient {
  /**
   * Invoke one allowlisted read tool. Any other tool name throws
   * HEYGEN_STATUS_TOOL_NOT_PERMITTED before a transport is constructed,
   * so a forbidden call cannot reach the network.
   */
  callReadTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  readSession(sessionId: string): Promise<Record<string, unknown>>;
  readVideo(videoId: string): Promise<Record<string, unknown>>;
}

export function createHeyGenStatusClient(
  createTransport: HeyGenStatusTransportFactory = createHeyGenStatusTransport,
): HeyGenStatusClient {
  async function callReadTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!(HEYGEN_STATUS_TOOL_NAMES as readonly string[]).includes(name))
      throw new HeyGenStatusError(
        "HEYGEN_STATUS_TOOL_NOT_PERMITTED",
        `The HeyGen status path may not call "${name}".`,
      );
    const transport = await createTransport();
    try {
      const tools = await transport.listTools();
      if (!tools.some((tool) => tool.name === name))
        throw new HeyGenStatusError(
          "HEYGEN_STATUS_TOOL_UNAVAILABLE",
          `HeyGen does not advertise the read tool "${name}".`,
        );
      const result = await transport.callTool(name, args);
      return toolRecord(result, "HEYGEN_STATUS_LOOKUP_FAILED");
    } finally {
      await transport.disconnect();
    }
  }
  return {
    callReadTool,
    readSession: (sessionId) => callReadTool("get_video_agent_session", { session_id: sessionId }),
    readVideo: (videoId) => callReadTool("get_video", { video_id: videoId }),
  };
}

/** Shared default client; construction is inert until a read is attempted. */
export const heyGenStatusClient: HeyGenStatusClient = createHeyGenStatusClient();
