import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createPublicHttpsPost, HubError, type HttpPost, type StreamingHttpPost } from "./http.js";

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
  signal?: AbortSignal;
}

export interface LangdockToolCallRecord {
  id: string;
  name: string;
  /** Sanitized tool input (secrets stripped, values capped) — safe
   *  for display in an activity timeline and for the journal. */
  arguments: Record<string, unknown>;
}

export interface LangdockAgentTextCall {
  agentId: string;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
  maxSteps?: number;
  signal?: AbortSignal;
  onText?: (delta: string) => void;
  /** Live activity callbacks (paul, 2026-12-08): fired as the
   *  agent's tool steps actually happen in the stream, so the chat
   *  UI can show a truthful "Working" timeline. */
  onToolCall?: (call: LangdockToolCallRecord) => void;
  onToolResult?: (result: { toolCallId: string; success: boolean }) => void;
  /** Fired once, when the agent's first reasoning chunk arrives —
   *  the factual basis for a "Considering options" timeline step.
   *  Carries no reasoning content, only the event. */
  onReasoning?: () => void;
  /** Fired the moment a generated image appears in the stream, so
   *  the caller can copy it into durable storage while its signed
   *  URL is fresh — waiting until the end of a long run lost all
   *  six benchmark images on 2026-12-08. */
  onImage?: (image: { url: string; name?: string; mimeType?: string; model?: string }) => void;
}

export interface LangdockAgentTextResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Top-level keys of the stream's finish chunk, for diagnostics
   *  when the provider's usage fields move again. */
  usageChunkKeys?: string[];
  /** Census of every chunk type the stream carried, for transport
   *  diagnostics (e.g. where image parts actually travel). */
  chunkTypes?: string[];
  /** Structural shape of tool outputs seen in the stream: key paths
   *  and value kinds only — never values, so signed URLs and tool
   *  payloads stay out of logs and journals. */
  toolOutputShapes?: string[];
  /** Images the agent generated during the run, extracted from its
   *  image tool's output (observed live 2026-12-08: the stream's
   *  tool-output-available chunk carries output.images[] with
   *  url/name/mimeType). Provider URLs are signed and expire; the
   *  caller decides how to present and persist them. */
  images?: Array<{ url: string; name?: string; mimeType?: string; model?: string }>;
  /** The agent's working narration: the exact prefix of `text` that
   *  was emitted before the last tool step. The final answer is
   *  `text.slice(narration.length)`. Presentational only — the chat
   *  UI folds the narration into a collapsible activity record
   *  (paul, 2026-12-08) and shows the answer clean. Absent when the
   *  run used no tools or produced no narration. */
  narration?: string;
  /** Tool calls the agent actually made during the run, in stream
   *  order, with sanitized inputs. Absent when the run used no
   *  tools. Powers the persisted execution-activity record. */
  toolCalls?: LangdockToolCallRecord[];
  /** Text of the results the agent's tools returned, extracted from
   *  the stream's own tool-output chunks (capped per result).
   *  Continuation, repair and wrap-up calls are NEW API calls whose
   *  history Orba rebuilds from message text — without these, the
   *  agent loses the evidence of what its tools already returned
   *  and can disbelieve its own completed work (observed live
   *  2026-12-09: a successful delegation was retracted as
   *  "unbacked" in the continuation). The chat route folds them
   *  into the follow-up call's context. */
  toolResults?: Array<{ toolCallId: string; name: string; success: boolean; text: string }>;
  /** Stream lines the transport skipped as unparseable instead of
   *  failing the run. Diagnostic only. */
  skippedStreamLines?: number;
  /** The stream's finish reason ("stop", "tool-calls", "length", …).
   *  "tool-calls" means the agent was still working when its step
   *  budget ended — the signal for autonomous continuation. */
  finishReason?: string;
}

const USAGE_INPUT_KEYS = ["inputTokens", "promptTokens", "input_tokens", "prompt_tokens"];
const USAGE_OUTPUT_KEYS = ["outputTokens", "completionTokens", "output_tokens", "completion_tokens"];

/** Find token counts wherever the provider nests them (usage,
 *  totalUsage, messageMetadata, finish payloads, snake_case). */
function scanUsage(value: unknown, depth: number, acc: { input?: number; output?: number }): void {
  if (depth < 0 || typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  for (const key of USAGE_INPUT_KEYS)
    if (typeof record[key] === "number") acc.input = record[key] as number;
  for (const key of USAGE_OUTPUT_KEYS)
    if (typeof record[key] === "number") acc.output = record[key] as number;
  for (const nested of Object.values(record)) scanUsage(nested, depth - 1, acc);
}

export interface LangdockAgentApiClient {
  /** Run one agent with a structured-output schema. Returns the unvalidated structured value. */
  run(call: LangdockAgentApiCall): Promise<unknown>;
  /**
   * Run one agent as a conversation: full message history in, the
   * assistant's text out (streamed through onText when a streaming
   * transport is wired). This is the primary-intelligence path —
   * the agent answers with its own model, skills and actions; no
   * structured-output contract is imposed.
   */
  runText(call: LangdockAgentTextCall): Promise<LangdockAgentTextResult>;
}

const SENSITIVE_ARG_KEY = /token|secret|password|api[-_]?key|authorization|credential/i;

function sanitizeArgValue(value: unknown, depth: number): unknown {
  if (typeof value === "string")
    return value.length > 400 ? value.slice(0, 400) + "…" : value;
  if (Array.isArray(value))
    return depth > 2 ? [] : value.slice(0, 12).map((entry) => sanitizeArgValue(entry, depth + 1));
  if (isRecord(value)) {
    if (depth > 2) return {};
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value))
      if (!SENSITIVE_ARG_KEY.test(key)) out[key] = sanitizeArgValue(entry, depth + 1);
    return out;
  }
  return value;
}

/** Tool inputs reach display surfaces (activity timeline, journal):
 *  strip anything credential-shaped (bridge tools carry a run token)
 *  and cap the total size so a heredoc file write cannot bloat the
 *  conversation record. */
function sanitizeToolArguments(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const out: Record<string, unknown> = {};
  let budget = 2000;
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_ARG_KEY.test(key)) continue;
    const clean = sanitizeArgValue(entry, 0);
    const size = JSON.stringify(clean)?.length ?? 0;
    if (size > budget) { out[key] = "…"; continue; }
    budget -= size;
    out[key] = clean;
  }
  return out;
}

/** Extract a bounded text form of a tool result from its stream
 *  output, for the follow-up-call context (see toolResults on the
 *  result type). Handles the shapes the providers actually send:
 *  plain strings, MCP content arrays, worker {stdout, stderr}
 *  results, {text} records, and generic JSON. Image payloads are
 *  summarized by name so signed URLs never enter the history. */
export function toolResultText(output: unknown): string {
  const CAP = 1500;
  const cap = (value: string) => (value.length > CAP ? value.slice(0, CAP) + "…[truncated]" : value);
  if (typeof output === "string") return cap(output);
  if (!isRecord(output)) return "";
  if (Array.isArray(output.images)) {
    const names = output.images
      .filter(isRecord)
      .map((entry) => (typeof entry.name === "string" ? entry.name : "image"))
      .slice(0, 8);
    return cap(`Generated ${names.length} image(s): ${names.join(", ")}`);
  }
  if (Array.isArray(output.content)) {
    const parts = output.content
      .filter(isRecord)
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string);
    if (parts.length) return cap(parts.join("\n"));
  }
  if (typeof output.stdout === "string") {
    const stderr = typeof output.stderr === "string" && output.stderr.trim() ? `\nstderr: ${output.stderr}` : "";
    return cap(output.stdout + stderr);
  }
  if (typeof output.text === "string") return cap(output.text);
  try {
    return cap(JSON.stringify(output));
  } catch {
    return "";
  }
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
  streamPost?: StreamingHttpPost;
  timeoutMs?: number;
}): LangdockAgentApiClient {
  // Agent work is not a chat round-trip: image-generating agents
  // legitimately take minutes and return base64 assets inside the
  // structured delivery. The original limits (120 s, 1 MiB) killed
  // real deliveries on staging (photography TRANSPORT_TIMEOUT at
  // exactly 120 s twice; a build delivery RESPONSE_TOO_LARGE), so
  // the agent API gets limits sized for agent work.
  const post = deps.post ?? createPublicHttpsPost([LANGDOCK_AGENT_API_ENDPOINT], deps.timeoutMs ?? 300_000, 33_554_432);
  // Streaming is used when the deployment wires a streamPost (the web
  // runtime does); the buffered post remains for tests and any caller
  // that cannot stream.
  const streamPost = deps.streamPost;
  return {
    async runText(call) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(call.agentId) ||
          !Array.isArray(call.messages) || call.messages.length < 1 || call.messages.length > 100)
        throw new HubError("INVALID_AGENT_REQUEST");
      let totalBytes = 0;
      for (const message of call.messages) {
        if ((message.role !== "user" && message.role !== "assistant") ||
            typeof message.text !== "string" || !message.text.trim())
          throw new HubError("INVALID_AGENT_REQUEST");
        totalBytes += Buffer.byteLength(message.text);
      }
      if (totalBytes > 512_000) throw new HubError("INVALID_AGENT_REQUEST");
      const maxSteps = call.maxSteps ?? 10;
      if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 20)
        throw new HubError("INVALID_AGENT_REQUEST");
      const authorization = await deps.authorization();
      if (!/^Bearer [!-~]{10,4096}$/.test(authorization)) throw new HubError("LANGDOCK_API_KEY_UNSAFE");
      const baseBody = {
        agentId: call.agentId,
        messages: call.messages.map((message) => ({
          id: randomUUID(), role: message.role,
          parts: [{ type: "text", text: message.text }],
        })),
        maxSteps,
        imageResponseFormat: "url",
      };
      try {
        if (!streamPost) {
          const reply = await post(LANGDOCK_AGENT_API_ENDPOINT, { Authorization: authorization },
            JSON.stringify({ ...baseBody, stream: false }));
          if (reply.status < 200 || reply.status >= 300)
            throw new HubError(`LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_${reply.status}`);
          const body = reply.body as { messages?: Array<{ content?: unknown; parts?: unknown }> } | null;
          const last = Array.isArray(body?.messages) ? body.messages[body.messages.length - 1] : undefined;
          const rawText = (typeof last?.content === "string" ? last.content : undefined) ?? textFromParts(last?.parts) ?? "";
          const text = rawText.replace(/【toolu_[^】]*】/g, "");
          if (!text.trim()) throw new HubError("LANGDOCK_AGENT_EMPTY_RESULT");
          call.onText?.(text);
          return { text };
        }
        let text = "";
        // Agents cite their tool calls with 【toolu_…】 markers in the
        // text stream. Those are provider-internal references, not
        // prose: strip them (including markers split across deltas)
        // so they never reach a user surface or a journal. The
        // holdback must also catch a split INSIDE the marker prefix
        // itself (a delta ending in "【to" leaked the whole marker
        // on 2026-12-08): any trailing "【…" fragment that could
        // still grow into a marker is held until it resolves.
        const partialMarkerSuffix = (value: string): string => {
          const open = value.lastIndexOf("【");
          if (open < 0) return "";
          const tail = value.slice(open);
          if (tail.includes("】")) return "";
          const body = tail.slice(1);
          return "toolu_".startsWith(body) || body.startsWith("toolu_") ? tail : "";
        };
        let markerHoldback = "";
        const emitText = (delta: string, flush = false): void => {
          markerHoldback += delta;
          let out = markerHoldback.replace(/【toolu_[^】]*】/g, "");
          const partial = flush ? "" : partialMarkerSuffix(out);
          if (partial) {
            markerHoldback = partial;
            out = out.slice(0, out.length - partial.length);
          } else {
            markerHoldback = "";
          }
          if (out) { text += out; call.onText?.(out); }
        };
        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        let usageChunkKeys: string[] | undefined;
        let finishReason: string | undefined;
        const chunkTypeSet = new Set<string>();
        const toolOutputShapeSet = new Set<string>();
        const images: Array<{ url: string; name?: string; mimeType?: string; model?: string }> = [];
        const describeShape = (value: unknown, path: string, depth: number): void => {
          if (toolOutputShapeSet.size > 40) return;
          if (value === null || value === undefined) { toolOutputShapeSet.add(`${path}:null`); return; }
          if (Array.isArray(value)) {
            toolOutputShapeSet.add(`${path}:array(${value.length})`);
            if (depth < 3 && value.length) describeShape(value[0], `${path}[0]`, depth + 1);
            return;
          }
          if (typeof value === "object") {
            if (depth >= 3) { toolOutputShapeSet.add(`${path}:object`); return; }
            for (const [key, inner] of Object.entries(value as Record<string, unknown>))
              describeShape(inner, path ? `${path}.${key}` : key, depth + 1);
            return;
          }
          if (typeof value === "string") {
            if (/^https:\/\//.test(value)) {
              try {
                const url = new URL(value);
                const ext = url.pathname.includes(".") ? url.pathname.slice(url.pathname.lastIndexOf(".")).slice(0, 8) : "";
                toolOutputShapeSet.add(`${path}:url(${url.origin}${ext})`);
              } catch { toolOutputShapeSet.add(`${path}:str(${value.length})`); }
            } else if (value.startsWith("data:")) toolOutputShapeSet.add(`${path}:data(${value.slice(5, value.indexOf(";"))})`);
            else toolOutputShapeSet.add(`${path}:str(${value.length})`);
            return;
          }
          toolOutputShapeSet.add(`${path}:${typeof value}`);
        };
        let sawChunk = false;
        // Offset into the emitted text where the final answer begins:
        // everything emitted before the LAST tool step is the agent's
        // working narration (see the narration field docs).
        let answerStart = 0;
        // Live activity tracking: one record per tool call the agent
        // actually makes, keyed by the stream's toolCallId. Calls are
        // reported to the caller when their input is complete (or in
        // a final sweep), results when the output lands.
        let reasoningReported = false;
        const toolCallRecords = new Map<string, LangdockToolCallRecord & { emitted: boolean }>();
        const toolResultRecords = new Map<string, { toolCallId: string; name: string; success: boolean; text: string }>();
        const emitToolCall = (record: LangdockToolCallRecord & { emitted: boolean }): void => {
          if (record.emitted) return;
          record.emitted = true;
          call.onToolCall?.({ id: record.id, name: record.name, arguments: record.arguments });
        };
        const streamOutcome = await streamPost(
          LANGDOCK_AGENT_API_ENDPOINT,
          { Authorization: authorization },
          JSON.stringify({ ...baseBody, stream: true }),
          (chunk) => {
            sawChunk = true;
            if (!isRecord(chunk)) return;
            if (!reasoningReported && (chunk.type === "reasoning-start" || chunk.type === "reasoning-delta")) {
              reasoningReported = true;
              call.onReasoning?.();
            }
            if (typeof chunk.type === "string") {
              const keys = Object.keys(chunk).sort().join("+");
              chunkTypeSet.add(keys ? `${chunk.type}[${keys}]` : chunk.type);
            }
            if (chunk.type === "tool-input-start" || chunk.type === "tool-output-available")
              answerStart = text.length;
            if (
              (chunk.type === "tool-input-start" || chunk.type === "tool-input-available") &&
              typeof chunk.toolCallId === "string" && chunk.toolCallId
            ) {
              let record = toolCallRecords.get(chunk.toolCallId);
              if (!record && typeof chunk.toolName === "string" && chunk.toolName) {
                record = { id: chunk.toolCallId, name: chunk.toolName, arguments: {}, emitted: false };
                toolCallRecords.set(chunk.toolCallId, record);
              }
              if (record && chunk.type === "tool-input-available") {
                record.arguments = sanitizeToolArguments(chunk.input);
                emitToolCall(record);
              }
            }
            if (
              (chunk.type === "tool-output-available" || chunk.type === "tool-output-error") &&
              typeof chunk.toolCallId === "string" && chunk.toolCallId
            ) {
              const record = toolCallRecords.get(chunk.toolCallId);
              if (record) emitToolCall(record);
              call.onToolResult?.({
                toolCallId: chunk.toolCallId,
                success: chunk.type === "tool-output-available",
              });
              const resultText =
                chunk.type === "tool-output-available"
                  ? toolResultText(chunk.output)
                  : toolResultText(typeof chunk.errorText === "string" ? chunk.errorText : "Tool call failed.");
              if (resultText) {
                toolResultRecords.set(chunk.toolCallId, {
                  toolCallId: chunk.toolCallId,
                  name: record?.name ?? "tool",
                  success: chunk.type === "tool-output-available",
                  text: resultText,
                });
              }
            }
            if (chunk.type === "tool-output-available" && "output" in chunk) {
              describeShape(chunk.output, "output", 0);
              const toolOutput = chunk.output;
              if (isRecord(toolOutput) && Array.isArray(toolOutput.images)) {
                for (const entry of toolOutput.images) {
                  if (!isRecord(entry) || typeof entry.url !== "string") continue;
                  if (!entry.url.startsWith("https://") || entry.url.length > 4096) continue;
                  if (images.some((image) => image.url === entry.url)) continue;
                  const image = {
                    url: entry.url,
                    ...(typeof entry.name === "string" ? { name: entry.name.slice(0, 120) } : {}),
                    ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType.slice(0, 40) } : {}),
                    ...(typeof entry.model === "string" ? { model: entry.model.slice(0, 80) } : {}),
                  };
                  // Model attribution (paul, 2026-12-09): the image
                  // tool reports the model that actually produced
                  // each image; logging it makes silent provider
                  // or model substitution visible in the run record.
                  console.info(`[LANGDOCK] image generated model=${image.model ?? "unreported"} name=${image.name ?? "unnamed"}`);
                  images.push(image);
                  try { call.onImage?.(image); } catch {}
                }
              }
            }
            if (chunk.type === "text-delta") {
              const delta = typeof chunk.delta === "string" ? chunk.delta
                : typeof chunk.textDelta === "string" ? chunk.textDelta : "";
              if (delta) emitText(delta);
            }
            const acc: { input?: number; output?: number } = {};
            scanUsage(chunk, 3, acc);
            if (acc.input !== undefined) inputTokens = acc.input;
            if (acc.output !== undefined) outputTokens = acc.output;
            if (chunk.type === "finish" || chunk.type === "usage")
              usageChunkKeys = Object.keys(chunk).sort().slice(0, 40);
            if (chunk.type === "finish" && typeof chunk.finishReason === "string")
              finishReason = chunk.finishReason;
          },
          call.signal,
        );
        emitText("", true);
        for (const record of toolCallRecords.values()) emitToolCall(record);
        // A run that did real tool work but wrote no prose is a
        // valid result, not an empty one (2026-12-08: a 10-minute
        // refinement run with 24 tool calls and no narration was
        // reported to the user as "agent could not be reached").
        // Only a run with no text, no tools and no images is empty.
        if (!sawChunk || (!text.trim() && toolCallRecords.size === 0 && images.length === 0))
          throw new HubError("LANGDOCK_AGENT_EMPTY_RESULT");
        // Split only when a real answer follows the last tool step;
        // otherwise the whole text is the answer (e.g. an agent that
        // announces its generated image before the tool output lands).
        const narration = answerStart > 0 && text.slice(answerStart).trim() ? text.slice(0, answerStart) : "";
        const toolCalls = [...toolCallRecords.values()]
          .slice(0, 80)
          .map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
        const toolResults = [...toolResultRecords.values()].slice(0, 40);
        return { text, inputTokens, outputTokens, usageChunkKeys, chunkTypes: [...chunkTypeSet].slice(0, 24), toolOutputShapes: [...toolOutputShapeSet].slice(0, 40), ...(images.length ? { images } : {}), ...(narration.trim() ? { narration } : {}), ...(toolCalls.length ? { toolCalls } : {}), ...(toolResults.length ? { toolResults } : {}), ...(streamOutcome.skippedLines ? { skippedStreamLines: streamOutcome.skippedLines } : {}), ...(finishReason ? { finishReason } : {}) };
      } catch (error) {
        if (error instanceof HubError) {
          if (error.code === "AUTH_REQUIRED" || error.code === "HTTP_401" || error.code === "HTTP_403")
            throw new HubError("LANGDOCK_AGENT_API_UNAUTHORIZED");
          if (error.code.startsWith("HTTP_")) throw new HubError(`LANGDOCK_AGENT_API_UNAVAILABLE_${error.code}`);
        }
        throw error;
      }
    },
    async run(call) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(call.agentId) ||
          !call.brief.trim() || Buffer.byteLength(call.brief) > 64_000)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      const maxSteps = call.maxSteps ?? 10;
      if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 20)
        throw new HubError("INVALID_SPECIALIST_REQUEST");
      const authorization = await deps.authorization();
      if (!/^Bearer [!-~]{10,4096}$/.test(authorization)) throw new HubError("LANGDOCK_API_KEY_UNSAFE");
      const baseBody = {
        agentId: call.agentId,
        messages: [{ id: randomUUID(), role: "user", parts: [{ type: "text", text: call.brief }] }],
        maxSteps,
        // Agent-generated images come back as signed URLs, which the
        // delivery layer downloads, verifies and installs into Orba's
        // own storage; projects never depend on the provider URL
        // staying alive, and responses stay free of embedded base64.
        imageResponseFormat: "url",
        output: { type: "object", schema: call.outputSchema },
      };
      // Streaming transport (documented by Langdock): the buffered
      // response died at the provider's edge (HTTP 524 at ~125 s)
      // whenever an agent worked longer than the proxy window, while
      // a stream stays alive on keep-alive chunks. The stream is
      // reassembled into the same shape the extractor already reads:
      // accumulated assistant text plus any structured output the
      // provider attaches to the stream.
      let reply;
      try {
        if (!streamPost) {
          reply = await post(LANGDOCK_AGENT_API_ENDPOINT, { Authorization: authorization },
            JSON.stringify({ ...baseBody, stream: false }));
          if (reply.status < 200 || reply.status >= 300)
            throw new HubError(`LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_${reply.status}`);
          return extractLangdockStructuredValue(reply.body);
        }
        let text = "";
        let output: unknown;
        let sawChunk = false;
        await streamPost(
          LANGDOCK_AGENT_API_ENDPOINT,
          { Authorization: authorization },
          JSON.stringify({ ...baseBody, stream: true }),
          (chunk) => {
            sawChunk = true;
            if (!isRecord(chunk)) return;
            if (chunk.type === "text-delta") {
              if (typeof chunk.delta === "string") text += chunk.delta;
              else if (typeof chunk.textDelta === "string") text += chunk.textDelta;
            }
            if (chunk.output !== undefined) output = chunk.output;
            if (isRecord(chunk.message) && chunk.message.output !== undefined) output = chunk.message.output;
          },
          call.signal,
        );
        if (!sawChunk && output === undefined && !text)
          throw new HubError("LANGDOCK_SPECIALIST_INVALID_RESULT");
        reply = {
          status: 200,
          headers: {},
          body: {
            ...(output !== undefined ? { output } : {}),
            messages: [{ id: randomUUID(), role: "assistant", content: text }],
          },
        };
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
