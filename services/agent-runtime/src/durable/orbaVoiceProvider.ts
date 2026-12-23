/**
 * Orba Voice (Voicebox + Kokoro, CPU) as a durable provider.
 *
 * Contract, mirroring the MoneyPrinterTurbo provider:
 * - every outbound request is bound to a consumed approval (tool/action/target/argumentsSha256);
 * - speakers resolve only through the rights manifest (`voices`), and the live profile on the
 *   server must still match the manifest's engine + preset before any synthesis is requested;
 * - synthesis is one claim -> N sequential generations -> ONE acknowledgement; a failure after the
 *   first POST marks the intent `unknown` (never resubmitted, finalisation is recoverable from the
 *   receipt sidecar written next to the audio);
 * - the mixed dialogue is written locally (pure PCM concatenation, no external binaries), then goes
 *   through the shared quarantine -> re-read -> attest -> verified pipeline before a user can see it.
 *
 * The server is loopback-only and requires `X-Orba-Voice-Key`; the key never leaves memory here.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  CommandSchema,
  type DurableCommand,
  type PrincipalScope,
  assertScope,
  filesystemStorageKey,
} from "@orbaagent/shared/durable-contracts";
import {
  ProviderContractError,
  type RightsManifest,
  type VoiceRight,
  ingestVerifiedFile,
} from "./moneyPrinterProvider.js";
import type { DispatchIntent, SqliteProjectStore } from "./sqliteStore.js";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const VOICE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const PRINTABLE = /^[^\p{Cc}\p{Cs}\p{Cn}]+$/u;

export const VOICE_TOOL_ID = "orba-voice";
export const VOICE_ACTION_ID = "synthesize";
export const DIALOGUE_FILE = "dialogue.wav";
export const DIALOGUE_TIMELINE = "dialogue.json";
const RECEIPT_FILE = "generations.json";
const MAX_LINES = 40;
const MAX_LINE_CHARS = 600;
const MAX_TOTAL_CHARS = 6000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

/* ------------------------------- request model ----------------------------- */

export interface DialogueLine {
  speaker: string;
  text: string;
}

export interface DialogueRequest {
  title: string;
  lines: DialogueLine[];
  /** Silence inserted between consecutive lines. */
  pauseMs: number;
  seed: number;
}

export function validateDialogueRequest(input: unknown, manifest: RightsManifest): DialogueRequest {
  if (!isObject(input)) throw new ProviderContractError("DIALOGUE_INVALID");
  const title = input.title;
  if (
    typeof title !== "string" ||
    title.trim().length < 1 ||
    title.length > 200 ||
    !PRINTABLE.test(title)
  )
    throw new ProviderContractError("DIALOGUE_TITLE_INVALID");
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > MAX_LINES)
    throw new ProviderContractError("DIALOGUE_LINES_INVALID");
  let total = 0;
  const lines = input.lines.map((raw): DialogueLine => {
    if (!isObject(raw) || typeof raw.speaker !== "string" || typeof raw.text !== "string")
      throw new ProviderContractError("DIALOGUE_LINE_INVALID");
    const speaker = raw.speaker;
    const text = raw.text.replace(/\s+/g, " ").trim();
    if (!VOICE_ID.test(speaker)) throw new ProviderContractError("DIALOGUE_SPEAKER_INVALID");
    if (!manifest.voices.some((v) => v.voiceId === speaker))
      throw new ProviderContractError("SPEAKER_NOT_RIGHTS_CLEARED");
    if (text.length < 1 || text.length > MAX_LINE_CHARS || !PRINTABLE.test(text))
      throw new ProviderContractError("DIALOGUE_TEXT_INVALID");
    total += text.length;
    return { speaker, text };
  });
  if (total > MAX_TOTAL_CHARS) throw new ProviderContractError("DIALOGUE_TOO_LONG");
  const pauseMs = input.pauseMs === undefined ? 350 : input.pauseMs;
  if (typeof pauseMs !== "number" || !Number.isInteger(pauseMs) || pauseMs < 0 || pauseMs > 5000)
    throw new ProviderContractError("DIALOGUE_PAUSE_INVALID");
  const seed = input.seed === undefined ? 42 : input.seed;
  if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed > 2_147_483_647)
    throw new ProviderContractError("DIALOGUE_SEED_INVALID");
  return { title: title.trim(), lines, pauseMs, seed };
}

/** Canonical digest: field order is fixed so the approval binding is stable. */
export function dialogueRequestSha256(request: DialogueRequest): string {
  return sha(
    JSON.stringify({
      title: request.title,
      lines: request.lines.map((l) => ({ speaker: l.speaker, text: l.text })),
      pauseMs: request.pauseMs,
      seed: request.seed,
    }),
  );
}

/* ---------------------------------- client --------------------------------- */

export interface OrbaVoiceClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type GenerationState =
  | { status: "completed"; durationSeconds: number | null }
  | { status: "failed"; error: string }
  | { status: "pending" };

export class OrbaVoiceClient {
  readonly instanceKey: string;
  private readonly base: URL;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OrbaVoiceClientOptions) {
    const base = new URL(options.baseUrl);
    if (base.protocol !== "http:" && base.protocol !== "https:")
      throw new ProviderContractError("VOICE_BASE_URL_INVALID");
    if (base.search || base.hash || base.username || base.password)
      throw new ProviderContractError("VOICE_BASE_URL_INVALID");
    if (!/^[A-Za-z0-9]{32,256}$/.test(options.apiKey))
      throw new ProviderContractError("VOICE_API_KEY_INVALID");
    this.base = base;
    this.key = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.instanceKey = sha(`${this.base.origin}${this.base.pathname.replace(/\/+$/, "")}`);
  }

  private url(path: string): URL {
    return new URL(`${this.base.pathname.replace(/\/+$/, "")}${path}`, this.base.origin);
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<Response> {
    const headers: Record<string, string> = { "X-Orba-Voice-Key": this.key };
    if (body !== undefined) headers["content-type"] = "application/json";
    return this.fetchImpl(this.url(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async json(response: Response, maxBytes = 1024 * 1024): Promise<unknown> {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes)
      throw new ProviderContractError("VOICE_RESPONSE_TOO_LARGE");
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderContractError("VOICE_RESPONSE_NOT_JSON");
    }
  }

  async health(): Promise<boolean> {
    try {
      const res = await this.request("GET", "/", undefined, 5_000);
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Returns the preset the server will actually use for this profile, or null when absent. */
  async getProfile(profileId: string): Promise<{
    id: string;
    engine: string | null;
    presetVoiceId: string | null;
    voiceType: string | null;
  } | null> {
    if (!UUID.test(profileId)) throw new ProviderContractError("VOICE_PROFILE_ID_INVALID");
    const res = await this.request("GET", `/profiles/${profileId}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new ProviderContractError(`VOICE_PROFILE_HTTP_${res.status}`);
    const data = await this.json(res);
    if (!isObject(data) || data.id !== profileId)
      throw new ProviderContractError("VOICE_PROFILE_SHAPE");
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return {
      id: profileId,
      engine: str(data.preset_engine),
      presetVoiceId: str(data.preset_voice_id),
      voiceType: str(data.voice_type),
    };
  }

  /** One POST /generate. `accepted` carries the server's generation id (its receipt). */
  async generate(input: {
    profileId: string;
    text: string;
    seed: number;
    language?: string;
  }): Promise<
    | { kind: "accepted"; generationId: string }
    | { kind: "rejected"; httpStatus: number }
    | { kind: "uncertain"; reason: string }
  > {
    let res: Response;
    try {
      res = await this.request("POST", "/generate", {
        profile_id: input.profileId,
        text: input.text,
        language: input.language ?? "en",
        engine: "kokoro",
        seed: input.seed,
      });
    } catch (error) {
      return { kind: "uncertain", reason: error instanceof Error ? error.name : "TRANSPORT" };
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)
      return { kind: "rejected", httpStatus: res.status };
    if (!res.ok) return { kind: "uncertain", reason: `HTTP_${res.status}` };
    let data: unknown;
    try {
      data = await this.json(res);
    } catch {
      return { kind: "uncertain", reason: "RESPONSE_UNREADABLE" };
    }
    if (!isObject(data) || typeof data.id !== "string" || !UUID.test(data.id))
      return { kind: "uncertain", reason: "RECEIPT_SHAPE" };
    return { kind: "accepted", generationId: data.id.toLowerCase() };
  }

  async inspect(generationId: string): Promise<GenerationState> {
    if (!UUID.test(generationId)) throw new ProviderContractError("VOICE_GENERATION_ID_INVALID");
    const res = await this.request("GET", `/history/${generationId}`);
    if (!res.ok) throw new ProviderContractError(`VOICE_HISTORY_HTTP_${res.status}`);
    const data = await this.json(res);
    if (!isObject(data) || data.id !== generationId)
      throw new ProviderContractError("VOICE_HISTORY_SHAPE");
    if (data.status === "completed")
      return {
        status: "completed",
        durationSeconds: typeof data.duration === "number" ? data.duration : null,
      };
    if (data.status === "failed")
      return {
        status: "failed",
        error: typeof data.error_message === "string" ? data.error_message.slice(0, 200) : "FAILED",
      };
    return { status: "pending" };
  }

  /** Bounded polling; a timeout is a provider failure, not an excuse to resubmit. */
  async waitCompleted(
    generationId: string,
    options: { pollMs?: number; maxWaitMs?: number; sleep?: (ms: number) => Promise<void> } = {},
  ): Promise<GenerationState> {
    const pollMs = options.pollMs ?? 500;
    const maxWaitMs = options.maxWaitMs ?? 120_000;
    const sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const state = await this.inspect(generationId);
      if (state.status !== "pending") return state;
      if (Date.now() >= deadline) return { status: "failed", error: "GENERATION_TIMEOUT" };
      await sleep(pollMs);
    }
  }

  /** Bounded download of a finished generation's WAV into memory (lines are short). */
  async downloadAudio(generationId: string, maxBytes = MAX_LINE_BYTES): Promise<Buffer> {
    if (!UUID.test(generationId)) throw new ProviderContractError("VOICE_GENERATION_ID_INVALID");
    const res = await this.request("GET", `/audio/${generationId}`, undefined, 60_000);
    if (!res.ok || !res.body) throw new ProviderContractError(`VOICE_AUDIO_HTTP_${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) throw new ProviderContractError("VOICE_AUDIO_TOO_LARGE");
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderContractError("VOICE_AUDIO_TOO_LARGE");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }
}

/* ------------------------------- WAV assembly ------------------------------ */

export interface PcmWav {
  sampleRate: number;
  channels: number;
  bitsPerSample: 16;
  data: Buffer;
}

/** Strict RIFF/WAVE PCM16 parser (fmt + data chunks; extensible headers rejected). */
export function parsePcmWav(buffer: Buffer): PcmWav {
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  )
    throw new ProviderContractError("WAV_NOT_RIFF");
  let offset = 12;
  let fmt: { sampleRate: number; channels: number; bits: number; format: number } | null = null;
  let data: Buffer | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buffer.length) throw new ProviderContractError("WAV_TRUNCATED");
    if (id === "fmt ") {
      if (size < 16) throw new ProviderContractError("WAV_FMT_INVALID");
      fmt = {
        format: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        bits: buffer.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = buffer.subarray(start, end);
    }
    offset = end + (size % 2);
  }
  if (!fmt || !data) throw new ProviderContractError("WAV_CHUNKS_MISSING");
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels < 1 || fmt.channels > 2)
    throw new ProviderContractError("WAV_FORMAT_UNSUPPORTED");
  if (fmt.sampleRate < 8000 || fmt.sampleRate > 96000)
    throw new ProviderContractError("WAV_RATE_INVALID");
  const frame = fmt.channels * 2;
  if (data.length % frame !== 0) throw new ProviderContractError("WAV_DATA_MISALIGNED");
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bitsPerSample: 16, data };
}

export function encodePcmWav(wav: PcmWav): Buffer {
  const header = Buffer.alloc(44);
  const blockAlign = wav.channels * 2;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + wav.data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(wav.channels, 22);
  header.writeUInt32LE(wav.sampleRate, 24);
  header.writeUInt32LE(wav.sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(wav.data.length, 40);
  return Buffer.concat([header, wav.data]);
}

export interface TimelineEntry {
  index: number;
  speaker: string;
  text: string;
  startSeconds: number;
  endSeconds: number;
  generationId: string;
  lineSha256: string;
}

/** Concatenate PCM16 lines with `pauseMs` of silence between them; all lines must share format. */
export function assembleDialogue(
  lines: { wav: PcmWav; speaker: string; text: string; generationId: string; lineSha256: string }[],
  pauseMs: number,
): { wav: PcmWav; timeline: TimelineEntry[] } {
  if (lines.length < 1) throw new ProviderContractError("DIALOGUE_EMPTY");
  const { sampleRate, channels } = lines[0].wav;
  const frame = channels * 2;
  const pauseFrames = Math.round((sampleRate * pauseMs) / 1000);
  const silence = Buffer.alloc(pauseFrames * frame);
  const parts: Buffer[] = [];
  const timeline: TimelineEntry[] = [];
  let frames = 0;
  lines.forEach((line, index) => {
    if (line.wav.sampleRate !== sampleRate || line.wav.channels !== channels)
      throw new ProviderContractError("WAV_FORMAT_MISMATCH");
    if (index > 0) {
      parts.push(silence);
      frames += pauseFrames;
    }
    const start = frames / sampleRate;
    parts.push(line.wav.data);
    frames += line.wav.data.length / frame;
    timeline.push({
      index,
      speaker: line.speaker,
      text: line.text,
      startSeconds: Number(start.toFixed(3)),
      endSeconds: Number((frames / sampleRate).toFixed(3)),
      generationId: line.generationId,
      lineSha256: line.lineSha256,
    });
  });
  return { wav: { sampleRate, channels, bitsPerSample: 16, data: Buffer.concat(parts) }, timeline };
}

/* ----------------------------- store orchestration ------------------------- */

export interface VoiceDispatchEnvironment {
  client: OrbaVoiceClient;
  manifest: RightsManifest;
  /** Root of the existing upload/artifact tree; files land under <root>/<tenantId>/<bundle>/. */
  uploadRoot: string;
  workerId: string;
  /** Test hooks. */
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type VoiceDispatchOutcome =
  | { outcome: "nothing_to_dispatch" }
  | { outcome: "submitted"; intent: DispatchIntent; providerJobId: string; generationIds: string[] }
  | { outcome: "rejected"; intent: DispatchIntent; errorCode: string }
  | { outcome: "uncertain"; intent: DispatchIntent; reason: string };

interface Receipt {
  version: 1;
  intentId: string;
  executionId: string;
  providerJobId: string;
  argumentsSha256: string;
  generationIds: string[];
  voices: { speaker: string; profileId: string; engine: string; presetVoiceId: string }[];
}

function bundleDir(uploadRoot: string, scope: PrincipalScope, executionId: string) {
  const bundle = `voice-${executionId}`;
  const tenantDir = resolve(uploadRoot, scope.tenantId);
  const dir = resolve(tenantDir, bundle);
  if (!isAbsolute(uploadRoot) || !dir.startsWith(tenantDir + sep))
    throw new ProviderContractError("PATH_ESCAPE");
  return { bundle, dir };
}

function resolveVoice(manifest: RightsManifest, speaker: string): VoiceRight {
  const voice = manifest.voices.find((v) => v.voiceId === speaker);
  if (!voice) throw new ProviderContractError("SPEAKER_NOT_RIGHTS_CLEARED");
  return voice;
}

/** Claim the next approved dispatch, verify the server-side profiles against the manifest, run the
 * generations sequentially and persist ONE receipt (the digest of the ordered generation ids).
 * Line audio and the receipt sidecar are written to the bundle directory so finalisation can be
 * completed later without talking to the provider again. */
export async function submitDialogueDispatch(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  projectId: string,
  request: DialogueRequest,
  env: VoiceDispatchEnvironment,
): Promise<VoiceDispatchOutcome> {
  const validated = validateDialogueRequest(request, env.manifest);
  const argumentsSha256 = dialogueRequestSha256(validated);
  const claim = await store.claimNextDispatch(scope, projectId, env.workerId);
  if (!claim) return { outcome: "nothing_to_dispatch" };
  const lease = claim.leaseToken;
  if (!lease) throw new ProviderContractError("LEASE_MISSING");
  const reject = async (errorCode: string): Promise<VoiceDispatchOutcome> => ({
    outcome: "rejected",
    intent: await store.rejectDispatch(scope, claim.id, lease, errorCode),
    errorCode,
  });
  if (
    claim.binding.tool !== VOICE_TOOL_ID ||
    claim.binding.action !== VOICE_ACTION_ID ||
    claim.binding.targetId !== env.client.instanceKey ||
    claim.binding.argumentsSha256 !== argumentsSha256
  )
    return reject("BINDING_MISMATCH");

  // Live profile check: the server must still map each profile to the manifest's engine+preset.
  const speakers = [...new Set(validated.lines.map((l) => l.speaker))];
  const voices: Receipt["voices"] = [];
  for (const speaker of speakers) {
    const right = resolveVoice(env.manifest, speaker);
    let profile: Awaited<ReturnType<OrbaVoiceClient["getProfile"]>>;
    try {
      profile = await env.client.getProfile(right.profileId);
    } catch (error) {
      const code =
        error instanceof ProviderContractError ? error.message : "VOICE_PROFILE_LOOKUP_FAILED";
      return reject(code.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120));
    }
    if (
      !profile ||
      profile.voiceType !== "preset" ||
      profile.engine !== right.engine ||
      profile.presetVoiceId !== right.presetVoiceId
    )
      return reject("VOICE_PROFILE_MISMATCH");
    voices.push({
      speaker,
      profileId: right.profileId,
      engine: right.engine,
      presetVoiceId: right.presetVoiceId,
    });
  }

  const { dir } = bundleDir(env.uploadRoot, scope, claim.executionId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const generationIds: string[] = [];
  const uncertain = async (reason: string): Promise<VoiceDispatchOutcome> => ({
    outcome: "uncertain",
    intent: await store.markDispatchUncertain(scope, claim.id, lease),
    reason,
  });
  for (const [index, line] of validated.lines.entries()) {
    const right = resolveVoice(env.manifest, line.speaker);
    const result = await env.client.generate({
      profileId: right.profileId,
      text: line.text,
      seed: validated.seed + index,
    });
    if (result.kind === "rejected") {
      // A definite 4xx before anything was accepted is a clean rejection; afterwards the earlier
      // generations exist on the server, so the intent must be treated as uncertain.
      if (generationIds.length === 0) return reject(`PROVIDER_REJECTED_${result.httpStatus}`);
      return uncertain(`LINE_${index}_REJECTED_${result.httpStatus}`);
    }
    if (result.kind === "uncertain") return uncertain(`LINE_${index}_${result.reason}`);
    generationIds.push(result.generationId);
    const state = await env.client.waitCompleted(result.generationId, {
      pollMs: env.pollMs,
      maxWaitMs: env.maxWaitMs,
      sleep: env.sleep,
    });
    if (state.status !== "completed")
      return uncertain(
        `LINE_${index}_${state.status === "failed" ? state.error : "PENDING"}`.slice(0, 120),
      );
    let bytes: Buffer;
    try {
      bytes = await env.client.downloadAudio(result.generationId);
      parsePcmWav(bytes);
    } catch (error) {
      return uncertain(
        `LINE_${index}_${error instanceof ProviderContractError ? error.message : "DOWNLOAD_FAILED"}`,
      );
    }
    await writeAtomic(join(dir, lineFileName(index)), bytes);
  }
  const providerJobId = `dlg-${sha(generationIds.join(","))}`;
  const receipt: Receipt = {
    version: 1,
    intentId: claim.id,
    executionId: claim.executionId,
    providerJobId,
    argumentsSha256,
    generationIds,
    voices,
  };
  await writeAtomic(join(dir, RECEIPT_FILE), Buffer.from(JSON.stringify(receipt)));
  const intent = await store.acknowledgeDispatch(scope, claim.id, lease, providerJobId);
  return { outcome: "submitted", intent, providerJobId, generationIds };
}

const lineFileName = (index: number) => `line-${String(index + 1).padStart(2, "0")}.wav`;

async function writeAtomic(destination: string, bytes: Buffer): Promise<void> {
  const temp = `${destination}.${randomUUID()}.part`;
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Finalise a submitted dispatch: re-read the line audio written under the receipt, assemble the
 * dialogue, record the provider observation (succeeded + evidence digest) and run the shared
 * verification pipeline. Never contacts the provider; idempotent per command key. */
export async function finalizeDialogueDispatch(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  command: DurableCommand,
  intentId: string,
  env: Pick<VoiceDispatchEnvironment, "client" | "manifest" | "uploadRoot">,
  options: { request: unknown; completeTask?: boolean },
): Promise<{
  artifactId: string;
  sha256: string;
  bytes: number;
  verified: boolean;
  executionStatus: string;
}> {
  CommandSchema.parse(command);
  assertScope(scope, command);
  const intent = await store.getDispatchForReconciliation(scope, intentId);
  if (
    intent.projectId !== command.projectId ||
    intent.binding.tool !== VOICE_TOOL_ID ||
    intent.binding.targetId !== env.client.instanceKey ||
    !intent.providerJobId
  )
    throw new ProviderContractError("BINDING_MISMATCH");
  const records = await store.load(scope, intent.projectId);
  if (!records) throw new ProviderContractError("PROJECT_MISSING");
  const execution = records.find((r) => r.id === intent.executionId);
  if (execution?.kind !== "execution") throw new ProviderContractError("EXECUTION_MISSING");
  const task = records.find((r) => r.id === execution.taskId);
  if (task?.kind !== "task") throw new ProviderContractError("TASK_MISSING");
  const criterion = task.criteria.find((c) => c.kind === "artifact");
  if (!criterion) throw new ProviderContractError("ARTIFACT_CRITERION_MISSING");
  const { bundle, dir } = bundleDir(env.uploadRoot, scope, execution.id);

  const receiptText = await readFile(join(dir, RECEIPT_FILE), "utf8").catch(() => null);
  if (receiptText === null) throw new ProviderContractError("RECEIPT_SIDECAR_MISSING");
  let receipt: Receipt;
  try {
    receipt = JSON.parse(receiptText) as Receipt;
  } catch {
    throw new ProviderContractError("RECEIPT_SIDECAR_CORRUPT");
  }
  if (
    !isObject(receipt) ||
    receipt.version !== 1 ||
    receipt.intentId !== intent.id ||
    receipt.executionId !== execution.id ||
    receipt.providerJobId !== intent.providerJobId ||
    receipt.argumentsSha256 !== intent.binding.argumentsSha256 ||
    !Array.isArray(receipt.generationIds) ||
    receipt.generationIds.length < 1 ||
    !receipt.generationIds.every((g) => typeof g === "string" && UUID.test(g)) ||
    `dlg-${sha(receipt.generationIds.join(","))}` !== intent.providerJobId
  )
    throw new ProviderContractError("RECEIPT_MISMATCH");

  // Line text/speakers come from the durable request (bound by argumentsSha256), not the sidecar.
  const request = validateDialogueRequest(options.request, env.manifest);
  if (dialogueRequestSha256(request) !== intent.binding.argumentsSha256)
    throw new ProviderContractError("REQUEST_BINDING_MISMATCH");
  if (request.lines.length !== receipt.generationIds.length)
    throw new ProviderContractError("RECEIPT_MISMATCH");

  if (execution.status !== "succeeded") {
    // Evidence digest = ordered digests of the line files actually on disk under the receipt.
    const lineDigests: string[] = [];
    for (let index = 0; index < receipt.generationIds.length; index += 1) {
      const bytes = await readFile(join(dir, lineFileName(index)));
      parsePcmWav(bytes);
      lineDigests.push(sha(bytes));
    }
    await store.reconcileProvider(command, intent.id, execution.version, {
      providerJobId: intent.providerJobId,
      requestSha256: execution.requestSha256,
      status: "succeeded",
      evidenceSha256: sha(lineDigests.join("\n")),
    });
  }
  const refreshed = await store.load(scope, intent.projectId);
  const producer = refreshed?.find((r) => r.id === execution.id);
  if (producer?.kind !== "execution" || producer.status !== "succeeded")
    throw new ProviderContractError("PRODUCER_NOT_SUCCESSFUL");
  const current = await store.getDispatchForReconciliation(scope, intentId);
  const storageKey = filesystemStorageKey(scope.tenantId, bundle, [DIALOGUE_FILE]);
  const artifactId = `${execution.id}.dialogue`;
  const ingest = await ingestVerifiedFile(
    store,
    scope,
    { ...command, idempotencyKey: `${command.idempotencyKey}.ingest` },
    {
      intent: current,
      execution: producer,
      task,
      criterion,
      records: refreshed ?? records,
      destination: join(dir, DIALOGUE_FILE),
      storageKey,
      bundle,
      fileName: DIALOGUE_FILE,
      artifactId,
      mediaType: "audio/wav",
      providerJobId: intent.providerJobId,
      completeTask: options.completeTask,
      produce: async (destination) => {
        const lines = await Promise.all(
          receipt.generationIds.map(async (generationId, index) => {
            const bytes = await readFile(join(dir, lineFileName(index)));
            const line = request.lines[index];
            return {
              generationId,
              wav: parsePcmWav(bytes),
              speaker: line.speaker,
              text: line.text,
              lineSha256: sha(bytes),
            };
          }),
        );
        const assembled = assembleDialogue(lines, request.pauseMs);
        const encoded = encodePcmWav(assembled.wav);
        await writeAtomic(destination, encoded);
        await writeAtomic(
          join(dir, DIALOGUE_TIMELINE),
          Buffer.from(
            JSON.stringify(
              {
                title: request.title,
                sampleRate: assembled.wav.sampleRate,
                channels: assembled.wav.channels,
                pauseMs: request.pauseMs,
                durationSeconds: assembled.timeline.at(-1)?.endSeconds ?? 0,
                dialogueSha256: sha(encoded),
                voices: receipt.voices.map((v) => {
                  const right = resolveVoice(env.manifest, v.speaker);
                  return {
                    ...v,
                    license: right.license,
                    model: right.model,
                    modelRevision: right.modelRevision,
                    rights: right.rights,
                  };
                }),
                lines: assembled.timeline,
              },
              null,
              2,
            ),
          ),
        );
        return { sha256: sha(encoded), bytes: encoded.length };
      },
    },
  );
  return { ...ingest, executionStatus: producer.status };
}
