import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createPublicHttpsPost, HubError, type HttpPost } from "./http.js";

export const LANGDOCK_AGENT_API_ENDPOINT = "https://api.langdock.com/agent/v1/chat/completions";
export const LANGDOCK_API_KEY_FILE_ENV = "ORBA_LANGDOCK_API_KEY_FILE";

/**
 * Read the Langdock workspace API key from its operator-provisioned file.
 * The discipline mirrors the HeyGen video pilot's key file exactly: the path
 * (named by ORBA_LANGDOCK_API_KEY_FILE unless overridden) must be absolute,
 * the file is opened without following symlinks, and it must be a regular
 * file owned by the process user with mode exactly 0400 and at most 4096
 * bytes. The key value is returned to the caller and is never logged, never
 * embedded in an error, and never accepted from an environment variable or
 * a request body.
 */
export async function readLangdockApiKeyFile(path: string | undefined = process.env[LANGDOCK_API_KEY_FILE_ENV]): Promise<string> {
  if (!path || !isAbsolute(path)) throw new HubError("LANGDOCK_API_KEY_UNAVAILABLE");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw new HubError("LANGDOCK_API_KEY_UNAVAILABLE");
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o400 || stat.size > 4096)
      throw new HubError("LANGDOCK_API_KEY_UNSAFE");
    const key = (await file.readFile({ encoding: "utf8" })).trim();
    if (!/^[!-~]{10,4096}$/.test(key)) throw new HubError("LANGDOCK_API_KEY_UNSAFE");
    return key;
  } finally {
    await file.close();
  }
}

export interface LangdockAgentApiCall {
  agentId: string;
  brief: string;
  outputSchema: unknown;
  maxSteps?: number;
}

export interface LangdockAgentApiClient {
  /** Run one agent with a structured-output schema. Returns the unvalidated structured value. */
  run(call: LangdockAgentApiCall): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new HubError("LANGDOCK_SPECIALIST_INVALID_RESULT");
  }
}

function textFromParts(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const texts = value
    .filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => (part as { text: string }).text);
  return texts.length ? texts.join("\n") : undefined;
}

/**
 * Extract the structured value from an agent-API reply. The endpoint's
 * documented contract is a structured output object; the extractor accepts
 * that object directly, an `output` field, an OpenAI-style message content,
 * or a UIMessage text payload, and rejects everything else. The delivery
 * contract validation itself lives in langdock-delivery.ts.
 */
export function extractLangdockStructuredValue(body: unknown): unknown {
  if (typeof body === "string") return parseJsonText(body);
  if (!isRecord(body)) throw new HubError("LANGDOCK_SPECIALIST_INVALID_RESULT");
  if (Array.isArray(body.files) || Array.isArray(body.assets)) return body;
  if (body.output !== undefined)
    return typeof body.output === "string" ? parseJsonText(body.output) : body.output;
  if (Array.isArray(body.messages)) {
    const assistant = [...body.messages].reverse().find((m) => isRecord(m) && m.role === "assistant") ??
      body.messages[body.messages.length - 1];
    if (isRecord(assistant)) {
      if (typeof assistant.content === "string") return parseJsonText(assistant.content);
      const fromParts = textFromParts(assistant.parts) ?? textFromParts(assistant.content);
      if (fromParts !== undefined) return parseJsonText(fromParts);
    }
  }
  const choices = body.choices;
  if (Array.isArray(choices) && isRecord(choices[0]) && isRecord(choices[0].message)) {
    const content = choices[0].message.content;
    if (typeof content === "string") return parseJsonText(content);
    if (isRecord(content) || Array.isArray(content)) return content;
  }
  const partsText = textFromParts(body.parts) ?? textFromParts(body.content);
  if (partsText !== undefined) return parseJsonText(partsText);
  if (typeof body.text === "string") return parseJsonText(body.text);
  throw new HubError("LANGDOCK_SPECIALIST_INVALID_RESULT");
}

export function createLangdockAgentApiClient(deps: {
  authorization: () => Promise<string>;
  post?: HttpPost;
  timeoutMs?: number;
}): LangdockAgentApiClient {
  // Agent work is not a chat round-trip: image-generating agents
  // legitimately take minutes and return base64 assets inside the
  // structured delivery. The original limits (120 s, 1 MiB) killed
  // real deliveries on staging (photography TRANSPORT_TIMEOUT at
  // exactly 120 s twice; a build delivery RESPONSE_TOO_LARGE), so
  // the agent API gets limits sized for agent work.
  const post = deps.post ?? createPublicHttpsPost([LANGDOCK_AGENT_API_ENDPOINT], deps.timeoutMs ?? 300_000, 33_554_432);
  return {
    async run(call) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(call.agentId) ||
          !call.brief.trim() || Buffer.byteLength(call.brief) > 64_000)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      const maxSteps = call.maxSteps ?? 10;
      if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 20)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      const authorization = await deps.authorization();
      if (!/^Bearer [!-~]{10,4096}$/.test(authorization)) throw new HubError("LANGDOCK_API_KEY_UNSAFE");
      const body = JSON.stringify({
        agentId: call.agentId,
        messages: [{ id: randomUUID(), role: "user", parts: [{ type: "text", text: call.brief }] }],
        maxSteps,
        stream: false,
        output: { type: "object", schema: call.outputSchema },
      });
      let reply;
      try {
        reply = await post(LANGDOCK_AGENT_API_ENDPOINT, { Authorization: authorization }, body);
      } catch (error) {
        // Error codes only: a transport error body or header could contain
        // provider detail, and the authorization value must never surface.
        if (error instanceof HubError) {
          if (error.code === "AUTH_REQUIRED" || error.code === "HTTP_401" || error.code === "HTTP_403")
            throw new HubError("LANGDOCK_AGENT_API_UNAUTHORIZED");
          if (error.code.startsWith("HTTP_")) throw new HubError(`LANGDOCK_AGENT_API_UNAVAILABLE_${error.code}`);
        }
        throw error;
      }
      if (reply.status < 200 || reply.status >= 300)
        throw new HubError(`LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_${reply.status}`);
      return extractLangdockStructuredValue(reply.body);
    },
  };
}
