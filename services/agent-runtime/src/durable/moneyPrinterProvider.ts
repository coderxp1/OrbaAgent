/** Live MoneyPrinterTurbo provider adapter, bound to the INSTALLED contract observed on
 * 2026-10-29 (v1.3.9, commit 6992380c): POST /api/v1/videos (server-generated task_id),
 * GET /api/v1/tasks/{id}, GET /api/v1/tasks (paged), POST /api/v1/video_materials (multipart,
 * stored as <uuid>.<ext> inside the installation's own storage/local_videos directory),
 * GET /api/v1/download/{task_id}/{file} (task-directory files, incl. script.json).
 *
 * Invariants:
 * - Exactly ONE create request per dispatch intent. Transport uncertainty becomes an
 *   `unknown` execution immediately; recovery binds a provider task proven by exact request
 *   identity (script.json match) and NEVER resubmits.
 * - Only rights-manifest footage/narration/fonts can be requested. Stock providers, BGM and
 *   LLM script generation are not reachable from this adapter.
 * - Downloads are bounded, streamed to a temp file, digest-verified and container-checked
 *   before an artifact record exists; the artifact is quarantined until a verify execution
 *   re-reads the stored bytes.
 * - No credential is ever serialized, logged or placed in a URL.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  CommandSchema,
  type DurableCommand,
  type DurableRecord,
  type PrincipalScope,
  assertScope,
  filesystemStorageKey,
} from "@orbaagent/shared/durable-contracts";
import { MoneyPrinterReader } from "./moneyPrinterReader.js";
import type { DispatchIntent, SqliteProjectStore } from "./sqliteStore.js";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/;
const STORED_MATERIAL = /^[a-f0-9]{32}\.[a-z0-9]{1,5}$/;
const FOOTAGE_EXT = /\.(mp4|mov|webm|mkv|avi|jpg|jpeg|png|webp)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|flac|ogg)$/i;
const FONT_EXT = /\.(ttf|ttc|otf)$/i;
const PRINTABLE = /^[^\p{Cc}\p{Cs}\p{Cn}]+$/u;
export const TOOL_ID = "moneyprinterturbo";
export const ACTION_ID = "render";

export class ProviderContractError extends Error {}

/* ----------------------------- rights manifest ----------------------------- */

export interface FootageRight {
  file: string;
  sha256: string;
  license: string;
  source: string;
  rightsHolder: string;
}
export interface NarrationRight {
  /** Either a cleared TTS voice name (provider rights documented) or a cleared audio file. */
  voiceName?: string;
  audioFile?: string;
  sha256?: string;
  provider: string;
  rights: string;
}
export interface FontRight {
  fileName: string;
  license: string;
  source: string;
  /** Present when the generator hashed the installed file; used by the local compose step. */
  sha256?: string;
}
/** A synthetic preset voice served by Orba Voice. No real person is cloned; provenance of the
 * model and voicepack is recorded so output can be traced to its licence terms. */
export interface VoiceRight {
  /** Stable role id used in dialogue requests, e.g. "billionaire". */
  voiceId: string;
  provider: "orba-voice";
  engine: string;
  presetVoiceId: string;
  /** Orba Voice profile id that must resolve to engine+presetVoiceId on the server. */
  profileId: string;
  license: string;
  model: string;
  modelRevision: string;
  rights: string;
}
export interface RightsManifest {
  version: 1;
  footage: FootageRight[];
  narration: NarrationRight[];
  fonts: FontRight[];
  /** Optional: absent in manifests written before Orba Voice existed. */
  voices: VoiceRight[];
}
const nonEmpty = (v: unknown, max = 500): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && PRINTABLE.test(v);

/** Strict parser: every asset needs provenance. Anything else is not a cleared asset. */
export function parseRightsManifest(text: string): RightsManifest {
  if (typeof text !== "string" || text.length > 1_000_000)
    throw new ProviderContractError("RIGHTS_MANIFEST_TOO_LARGE");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProviderContractError("RIGHTS_MANIFEST_INVALID_JSON");
  }
  if (!isObject(raw) || raw.version !== 1)
    throw new ProviderContractError("RIGHTS_MANIFEST_VERSION");
  const list = (key: string): unknown[] => {
    const value = raw[key];
    if (!Array.isArray(value) || value.length > 1000)
      throw new ProviderContractError(`RIGHTS_MANIFEST_${key.toUpperCase()}`);
    return value;
  };
  const footage = list("footage").map((item): FootageRight => {
    if (
      !isObject(item) ||
      !nonEmpty(item.file, 200) ||
      !SAFE_FILE.test(item.file) ||
      !FOOTAGE_EXT.test(item.file) ||
      typeof item.sha256 !== "string" ||
      !DIGEST.test(item.sha256) ||
      !nonEmpty(item.license) ||
      !nonEmpty(item.source, 2000) ||
      !nonEmpty(item.rightsHolder)
    )
      throw new ProviderContractError("RIGHTS_MANIFEST_FOOTAGE_ENTRY");
    return {
      file: item.file,
      sha256: item.sha256,
      license: item.license,
      source: item.source,
      rightsHolder: item.rightsHolder,
    };
  });
  const narration = list("narration").map((item): NarrationRight => {
    if (!isObject(item) || !nonEmpty(item.provider) || !nonEmpty(item.rights, 2000))
      throw new ProviderContractError("RIGHTS_MANIFEST_NARRATION_ENTRY");
    const hasVoice = item.voiceName !== undefined;
    const hasFile = item.audioFile !== undefined;
    if (hasVoice === hasFile) throw new ProviderContractError("RIGHTS_MANIFEST_NARRATION_ENTRY");
    if (hasVoice) {
      if (!nonEmpty(item.voiceName, 120) || !/^[A-Za-z][A-Za-z0-9_-]{0,119}$/.test(item.voiceName))
        throw new ProviderContractError("RIGHTS_MANIFEST_NARRATION_ENTRY");
      return { voiceName: item.voiceName, provider: item.provider, rights: item.rights };
    }
    if (
      !nonEmpty(item.audioFile, 200) ||
      !SAFE_FILE.test(item.audioFile) ||
      !AUDIO_EXT.test(item.audioFile) ||
      typeof item.sha256 !== "string" ||
      !DIGEST.test(item.sha256)
    )
      throw new ProviderContractError("RIGHTS_MANIFEST_NARRATION_ENTRY");
    return {
      audioFile: item.audioFile,
      sha256: item.sha256,
      provider: item.provider,
      rights: item.rights,
    };
  });
  const fonts = list("fonts").map((item): FontRight => {
    if (
      !isObject(item) ||
      !nonEmpty(item.fileName, 200) ||
      !SAFE_FILE.test(item.fileName) ||
      !FONT_EXT.test(item.fileName) ||
      !nonEmpty(item.license) ||
      !nonEmpty(item.source, 2000)
    )
      throw new ProviderContractError("RIGHTS_MANIFEST_FONT_ENTRY");
    if (item.sha256 !== undefined && (typeof item.sha256 !== "string" || !DIGEST.test(item.sha256)))
      throw new ProviderContractError("RIGHTS_MANIFEST_FONT_ENTRY");
    return {
      fileName: item.fileName,
      license: item.license,
      source: item.source,
      ...(typeof item.sha256 === "string" ? { sha256: item.sha256 } : {}),
    };
  });
  const VOICE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
  const voices = (raw.voices === undefined ? [] : list("voices")).map((item): VoiceRight => {
    if (
      !isObject(item) ||
      !nonEmpty(item.voiceId, 64) ||
      !VOICE_ID.test(item.voiceId) ||
      item.provider !== "orba-voice" ||
      !nonEmpty(item.engine, 40) ||
      !nonEmpty(item.presetVoiceId, 120) ||
      !nonEmpty(item.profileId, 120) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(item.profileId) ||
      !nonEmpty(item.license) ||
      !nonEmpty(item.model, 200) ||
      !nonEmpty(item.modelRevision, 120) ||
      !nonEmpty(item.rights, 2000)
    )
      throw new ProviderContractError("RIGHTS_MANIFEST_VOICE_ENTRY");
    return {
      voiceId: item.voiceId,
      provider: "orba-voice",
      engine: item.engine,
      presetVoiceId: item.presetVoiceId,
      profileId: item.profileId,
      license: item.license,
      model: item.model,
      modelRevision: item.modelRevision,
      rights: item.rights,
    };
  });
  const seenVoices = new Set<string>();
  for (const v of voices) {
    if (seenVoices.has(v.voiceId)) throw new ProviderContractError("RIGHTS_MANIFEST_DUPLICATE");
    seenVoices.add(v.voiceId);
  }
  const seen = new Set<string>();
  for (const f of footage) {
    if (seen.has(f.file)) throw new ProviderContractError("RIGHTS_MANIFEST_DUPLICATE");
    seen.add(f.file);
  }
  return { version: 1, footage, narration, fonts, voices };
}

/* ------------------------------ render request ----------------------------- */

export interface MoneyPrinterRenderRequest {
  subject: string;
  script: string;
  /** Manifest footage file names (relative to the rights root). */
  footage: string[];
  aspect: "9:16" | "16:9" | "1:1";
  clipDurationSeconds: number;
  concatMode: "sequential" | "random";
  subtitles: boolean;
  fontFileName: string;
  /** Exactly one of voiceName (manifest voice) or narrationFile (manifest audio). */
  voiceName?: string;
  narrationFile?: string;
  /** Optional owned background audio (manifest `narration[].audioFile`). The installed API
   * accepts it through `POST /api/v1/musics` + `bgm_type: "custom"`, so unlike narration files
   * it IS usable on the API path. */
  backgroundAudioFile?: string;
  threads: number;
}

export function validateRenderRequest(
  input: unknown,
  manifest: RightsManifest,
): MoneyPrinterRenderRequest {
  if (!isObject(input)) throw new ProviderContractError("RENDER_REQUEST_SHAPE");
  const {
    subject,
    script,
    footage,
    aspect,
    clipDurationSeconds,
    concatMode,
    subtitles,
    fontFileName,
    voiceName,
    narrationFile,
    backgroundAudioFile,
    threads,
  } = input;
  if (!nonEmpty(subject, 200) || /[[\]]/.test(subject))
    throw new ProviderContractError("RENDER_SUBJECT");
  if (!nonEmpty(script, 3000) && !(typeof script === "string" && /^[^\p{Cc}]*$/u.test(script)))
    throw new ProviderContractError("RENDER_SCRIPT");
  if (typeof script !== "string" || script.trim().length < 1 || script.length > 3000)
    throw new ProviderContractError("RENDER_SCRIPT");
  if (!Array.isArray(footage) || footage.length < 1 || footage.length > 20)
    throw new ProviderContractError("RENDER_FOOTAGE");
  const files = footage.map((f) => {
    if (typeof f !== "string" || !manifest.footage.some((m) => m.file === f))
      throw new ProviderContractError("FOOTAGE_NOT_RIGHTS_CLEARED");
    return f;
  });
  if (new Set(files).size !== files.length) throw new ProviderContractError("RENDER_FOOTAGE");
  if (aspect !== "9:16" && aspect !== "16:9" && aspect !== "1:1")
    throw new ProviderContractError("RENDER_ASPECT");
  if (
    typeof clipDurationSeconds !== "number" ||
    !Number.isInteger(clipDurationSeconds) ||
    clipDurationSeconds < 1 ||
    clipDurationSeconds > 10
  )
    throw new ProviderContractError("RENDER_CLIP_DURATION");
  if (concatMode !== "sequential" && concatMode !== "random")
    throw new ProviderContractError("RENDER_CONCAT_MODE");
  if (typeof subtitles !== "boolean") throw new ProviderContractError("RENDER_SUBTITLES");
  if (typeof fontFileName !== "string" || !manifest.fonts.some((f) => f.fileName === fontFileName))
    throw new ProviderContractError("FONT_NOT_RIGHTS_CLEARED");
  if ((voiceName === undefined) === (narrationFile === undefined))
    throw new ProviderContractError("RENDER_NARRATION_CHOICE");
  if (
    voiceName !== undefined &&
    (typeof voiceName !== "string" || !manifest.narration.some((n) => n.voiceName === voiceName))
  )
    throw new ProviderContractError("VOICE_NOT_RIGHTS_CLEARED");
  if (
    narrationFile !== undefined &&
    (typeof narrationFile !== "string" ||
      !manifest.narration.some((n) => n.audioFile === narrationFile))
  )
    throw new ProviderContractError("NARRATION_NOT_RIGHTS_CLEARED");
  if (
    backgroundAudioFile !== undefined &&
    (typeof backgroundAudioFile !== "string" ||
      !manifest.narration.some((n) => n.audioFile === backgroundAudioFile))
  )
    throw new ProviderContractError("BACKGROUND_AUDIO_NOT_RIGHTS_CLEARED");
  if (typeof threads !== "number" || !Number.isInteger(threads) || threads < 1 || threads > 4)
    throw new ProviderContractError("RENDER_THREADS");
  return {
    subject,
    script,
    footage: files,
    aspect,
    clipDurationSeconds,
    concatMode,
    subtitles,
    fontFileName,
    ...(voiceName !== undefined ? { voiceName } : {}),
    ...(narrationFile !== undefined ? { narrationFile } : {}),
    ...(backgroundAudioFile !== undefined ? { backgroundAudioFile } : {}),
    threads,
  };
}

/** Stable digest of the validated request; this is the approval binding argumentsSha256. */
export function renderRequestSha256(request: MoneyPrinterRenderRequest): string {
  const entries = request as unknown as Record<string, unknown>;
  const ordered = Object.keys(entries)
    .sort()
    .map((k) => [k, entries[k]]);
  return sha(JSON.stringify(ordered));
}

/** Correlation is carried in video_subject because the installed API persists the subject in
 * the task's script.json while it does NOT persist the x-task-id request header. */
export function correlatedSubject(subject: string, intentId: string): string {
  return `${subject} [orba:${intentId}]`;
}

/* ---------------------------------- client --------------------------------- */

export type SubmissionResult =
  | { kind: "accepted"; providerJobId: string; payloadSha256: string; responseSha256: string }
  | { kind: "rejected"; httpStatus: number; payloadSha256: string }
  | { kind: "uncertain"; reason: string; payloadSha256: string };

export interface MoneyPrinterClientOptions {
  baseUrl: string;
  apiKey?: string;
  /** Required to talk to an installation whose app.api_key is empty; loopback only. */
  allowUnauthenticatedLoopback?: boolean;
  timeoutMs?: number;
  downloadTimeoutMs?: number;
}

export class MoneyPrinterClient {
  readonly reader: MoneyPrinterReader;
  readonly instanceKey: string;
  readonly loopback: boolean;
  private readonly base: URL;
  readonly #token: string | undefined;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;

  constructor(options: MoneyPrinterClientOptions) {
    this.reader = new MoneyPrinterReader({
      baseUrl: options.baseUrl,
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      timeoutMs: options.timeoutMs ?? 5000,
    });
    this.base = new URL(options.baseUrl);
    this.loopback = ["localhost", "127.0.0.1", "[::1]"].includes(this.base.hostname);
    if (options.apiKey === undefined && !(this.loopback && options.allowUnauthenticatedLoopback))
      throw new ProviderContractError("PROVIDER_CREDENTIAL_REQUIRED");
    this.#token = options.apiKey;
    this.instanceKey = this.reader.instanceKey;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 120000;
    if (
      !Number.isSafeInteger(this.downloadTimeoutMs) ||
      this.downloadTimeoutMs < 1000 ||
      this.downloadTimeoutMs > 600000
    )
      throw new ProviderContractError("INVALID_TIMEOUT");
  }
  toJSON() {
    return { instanceKey: this.instanceKey, loopback: this.loopback };
  }
  private url(path: string): string {
    return `${this.base.origin}${this.base.pathname.replace(/\/+$/, "")}/api/v1${path}`;
  }
  private headers(
    correlationId: string,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    return {
      accept: "application/json",
      "x-task-id": correlationId,
      ...(this.#token ? { "x-api-key": this.#token } : {}),
      ...extra,
    };
  }
  private async readBounded(response: Response, max: number): Promise<Buffer | null> {
    const declared = response.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.length;
        if (size > max) {
          await reader.cancel();
          return null;
        }
        chunks.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }

  /** Push a manifest asset (`<rightsRoot>/footage/<file>`, the layout produced by
   * infra/experiments/moneyprinterturbo/rights/) into the installation's managed material
   * directory. The bytes are digest-checked against the manifest BEFORE they leave this process. */
  async uploadMaterial(
    rightsRoot: string,
    right: FootageRight,
    correlationId: string,
    maxBytes = 200 * 1024 * 1024,
  ): Promise<string> {
    return this.uploadOwnedFile(
      join(rightsRoot, "footage"),
      right.file,
      right.sha256,
      "/video_materials",
      "FOOTAGE",
      "MATERIAL_UPLOAD",
      correlationId,
      maxBytes,
    );
  }

  /** Push an owned audio file (`<rightsRoot>/narration/<file>`) into the installation's BGM
   * directory via `POST /api/v1/musics` (30 MiB server cap). Returns the stored UUID name. */
  async uploadBackgroundAudio(
    rightsRoot: string,
    right: NarrationRight,
    correlationId: string,
    maxBytes = 30 * 1024 * 1024,
  ): Promise<string> {
    if (right.audioFile === undefined || right.sha256 === undefined)
      throw new ProviderContractError("BACKGROUND_AUDIO_NOT_A_FILE");
    return this.uploadOwnedFile(
      join(rightsRoot, "narration"),
      right.audioFile,
      right.sha256,
      "/musics",
      "BACKGROUND_AUDIO",
      "MUSIC_UPLOAD",
      correlationId,
      maxBytes,
    );
  }

  private async uploadOwnedFile(
    dir: string,
    name: string,
    expectedSha256: string,
    path: "/video_materials" | "/musics",
    kind: string,
    stage: string,
    correlationId: string,
    maxBytes: number,
  ): Promise<string> {
    const file = containedFile(dir, name);
    const info = await lstat(file);
    if (!info.isFile() || info.size < 1 || info.size > maxBytes)
      throw new ProviderContractError(`${kind}_FILE_UNUSABLE`);
    const bytes = await readFile(file);
    if (sha(bytes) !== expectedSha256) throw new ProviderContractError(`${kind}_DIGEST_MISMATCH`);
    const form = new FormData();
    form.set("file", new Blob([bytes]), name);
    const response = await fetch(this.url(path), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(this.downloadTimeoutMs),
      headers: this.headers(correlationId),
      body: form,
    });
    const body = response.ok ? await this.readBounded(response, 65536) : null;
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProviderContractError(`${stage}_HTTP_${response.status}`);
    }
    let value: unknown;
    try {
      value = JSON.parse((body ?? Buffer.alloc(0)).toString("utf8"));
    } catch {
      throw new ProviderContractError(`${stage}_INVALID_RESPONSE`);
    }
    if (
      !isObject(value) ||
      value.status !== 200 ||
      !isObject(value.data) ||
      typeof value.data.file !== "string" ||
      !STORED_MATERIAL.test(value.data.file)
    )
      throw new ProviderContractError(`${stage}_INVALID_RESPONSE`);
    return value.data.file;
  }

  /** Build the exact TaskVideoRequest body for the installed API. No stock source, no BGM,
   * no LLM path (script supplied, terms supplied). */
  buildPayload(
    request: MoneyPrinterRenderRequest,
    intentId: string,
    storedMaterials: readonly string[],
    storedBackgroundAudio?: string,
  ): Record<string, unknown> {
    if (
      storedMaterials.length !== request.footage.length ||
      storedMaterials.some((m) => !STORED_MATERIAL.test(m))
    )
      throw new ProviderContractError("STORED_MATERIALS_MISMATCH");
    if (
      (request.backgroundAudioFile === undefined) !== (storedBackgroundAudio === undefined) ||
      (storedBackgroundAudio !== undefined && !STORED_MATERIAL.test(storedBackgroundAudio))
    )
      throw new ProviderContractError("STORED_BACKGROUND_AUDIO_MISMATCH");
    if (request.narrationFile !== undefined || request.voiceName === undefined)
      throw new ProviderContractError("NARRATION_FILE_REQUIRES_CLI_PATH");
    return {
      video_subject: correlatedSubject(request.subject, intentId),
      video_script: request.script,
      video_terms: ["orba"],
      video_source: "local",
      video_materials: storedMaterials.map((url) => ({ provider: "local", url, duration: 0 })),
      video_aspect: request.aspect,
      video_concat_mode: request.concatMode,
      video_clip_duration: request.clipDurationSeconds,
      video_count: 1,
      voice_name: request.voiceName,
      ...(storedBackgroundAudio !== undefined
        ? { bgm_type: "custom", bgm_file: storedBackgroundAudio, bgm_volume: 0.2 }
        : { bgm_type: "none" }),
      subtitle_enabled: request.subtitles,
      font_name: request.fontFileName,
      n_threads: request.threads,
    };
  }

  /** Exactly one POST. 2xx+valid body = accepted; 4xx (except 408) = rejected before a task
   * existed (installed create_task rolls back state on 400/429); anything else = uncertain. */
  async submit(intentId: string, payload: Record<string, unknown>): Promise<SubmissionResult> {
    if (!UUID.test(intentId)) throw new ProviderContractError("INVALID_CORRELATION");
    const body = JSON.stringify(payload);
    const payloadSha256 = sha(body);
    let response: Response;
    try {
      response = await fetch(this.url("/videos"), {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: this.headers(intentId, { "content-type": "application/json" }),
        body,
      });
    } catch {
      return { kind: "uncertain", reason: "TRANSPORT_FAILURE", payloadSha256 };
    }
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      await response.body?.cancel();
      return { kind: "rejected", httpStatus: response.status, payloadSha256 };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: "uncertain", reason: `HTTP_${response.status}`, payloadSha256 };
    }
    const bytes = await this.readBounded(response, 65536);
    if (!bytes) return { kind: "uncertain", reason: "RESPONSE_TOO_LARGE", payloadSha256 };
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { kind: "uncertain", reason: "INVALID_JSON", payloadSha256 };
    }
    if (
      !isObject(value) ||
      value.status !== 200 ||
      !isObject(value.data) ||
      typeof value.data.task_id !== "string" ||
      !UUID.test(value.data.task_id)
    )
      return { kind: "uncertain", reason: "INVALID_CREATE_RESPONSE", payloadSha256 };
    return {
      kind: "accepted",
      providerJobId: value.data.task_id.toLowerCase(),
      payloadSha256,
      responseSha256: sha(bytes),
    };
  }

  /** Receipt-less recovery by exact request identity: page through the installation's task
   * list and read each candidate's script.json through the API. Never creates anything. */
  async recoverByIdentity(
    intentId: string,
    expected: { subject: string; script: string },
    limits = { maxPages: 5, pageSize: 50 },
  ): Promise<string | null> {
    if (!UUID.test(intentId)) throw new ProviderContractError("INVALID_CORRELATION");
    const wanted = correlatedSubject(expected.subject, intentId);
    const matches = new Set<string>();
    for (let page = 1; page <= limits.maxPages; page++) {
      const list = await this.getJson(
        `/tasks?page=${page}&page_size=${limits.pageSize}`,
        intentId,
        262144,
      );
      if (!isObject(list) || !isObject(list.data) || !Array.isArray(list.data.tasks)) return null;
      const ids = list.data.tasks
        .map((t) => (isObject(t) && typeof t.task_id === "string" ? t.task_id.toLowerCase() : ""))
        .filter((id) => UUID.test(id));
      for (const id of ids) {
        const script = await this.getJson(`/download/${id}/script.json`, intentId, 65536);
        if (
          isObject(script) &&
          isObject(script.params) &&
          script.params.video_subject === wanted &&
          script.params.video_script === expected.script
        )
          matches.add(id);
      }
      if (ids.length < limits.pageSize) break;
    }
    if (matches.size > 1) throw new ProviderContractError("AMBIGUOUS_RECOVERY");
    return matches.size === 1 ? [...matches][0] : null;
  }
  private async getJson(path: string, correlationId: string, max: number): Promise<unknown> {
    try {
      const response = await fetch(this.url(path), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: this.headers(correlationId),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const bytes = await this.readBounded(response, max);
      if (!bytes) return null;
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      return null;
    }
  }

  /** Bounded streaming download of one task artifact into `destination`, written via a temp
   * file in the same directory. Verifies Content-Length (when declared), the byte cap, the
   * ISO BMFF `ftyp` signature and returns the SHA-256 of exactly the bytes written. */
  async downloadArtifact(
    providerJobId: string,
    fileName: string,
    destination: string,
    maxBytes: number,
    correlationId: string,
  ): Promise<{ sha256: string; bytes: number }> {
    if (!UUID.test(providerJobId)) throw new ProviderContractError("INVALID_PROVIDER_JOB");
    if (!SAFE_FILE.test(fileName) || !fileName.toLowerCase().endsWith(".mp4"))
      throw new ProviderContractError("UNSUPPORTED_ARTIFACT");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024)
      throw new ProviderContractError("INVALID_BYTE_CAP");
    const response = await fetch(this.url(`/download/${providerJobId}/${fileName}`), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(this.downloadTimeoutMs),
      headers: this.headers(correlationId, { accept: "video/mp4, application/octet-stream" }),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ProviderContractError(`ARTIFACT_HTTP_${response.status}`);
    }
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type && type !== "video/mp4" && type !== "application/octet-stream") {
      await response.body.cancel();
      throw new ProviderContractError("ARTIFACT_CONTENT_TYPE");
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
      await response.body.cancel();
      throw new ProviderContractError("ARTIFACT_TOO_LARGE");
    }
    const temp = `${destination}.${randomUUID()}.part`;
    const handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    const hash = createHash("sha256");
    let size = 0;
    let head = Buffer.alloc(0);
    const reader = response.body.getReader();
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.length;
        if (size > maxBytes) throw new ProviderContractError("ARTIFACT_TOO_LARGE");
        if (head.length < 12) head = Buffer.concat([head, item.value]).subarray(0, 12);
        hash.update(item.value);
        await handle.write(item.value);
      }
      if (size < 12 || head.subarray(4, 8).toString("latin1") !== "ftyp")
        throw new ProviderContractError("ARTIFACT_NOT_MP4");
      if (declared !== null && Number(declared) !== size)
        throw new ProviderContractError("ARTIFACT_LENGTH_MISMATCH");
      await handle.sync();
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      await handle.close();
      await rm(temp, { force: true });
      throw error instanceof ProviderContractError
        ? error
        : new ProviderContractError("ARTIFACT_TRANSFER_FAILED");
    } finally {
      reader.releaseLock();
    }
    await handle.close();
    await rename(temp, destination);
    return { sha256: hash.digest("hex"), bytes: size };
  }
}

function containedFile(root: string, relative: string): string {
  if (!isAbsolute(root)) throw new ProviderContractError("ABSOLUTE_ROOT_REQUIRED");
  if (!SAFE_FILE.test(relative)) throw new ProviderContractError("UNSAFE_FILE_NAME");
  const file = resolve(root, relative);
  if (!file.startsWith(resolve(root) + sep)) throw new ProviderContractError("PATH_ESCAPE");
  return file;
}

/* ----------------------------- store orchestration ------------------------- */

export type DispatchOutcome =
  | { outcome: "nothing_to_dispatch" }
  | { outcome: "submitted"; intent: DispatchIntent; providerJobId: string; payloadSha256: string }
  | { outcome: "rejected"; intent: DispatchIntent; errorCode: string }
  | { outcome: "uncertain"; intent: DispatchIntent; reason: string };

export interface DispatchEnvironment {
  client: MoneyPrinterClient;
  manifest: RightsManifest;
  rightsRoot: string;
  workerId: string;
}

/** Claim the next approved dispatch for a project, push cleared footage, send ONE create
 * request and persist the provider receipt in the same lease. Binding mismatches and definite
 * rejections end the execution; transport doubt becomes `unknown` without retry. */
export async function submitMoneyPrinterDispatch(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  projectId: string,
  request: MoneyPrinterRenderRequest,
  env: DispatchEnvironment,
): Promise<DispatchOutcome> {
  const validated = validateRenderRequest(request, env.manifest);
  const argumentsSha256 = renderRequestSha256(validated);
  const claim = await store.claimNextDispatch(scope, projectId, env.workerId);
  if (!claim) return { outcome: "nothing_to_dispatch" };
  const lease = claim.leaseToken;
  if (!lease) throw new ProviderContractError("LEASE_MISSING");
  const reject = async (errorCode: string): Promise<DispatchOutcome> => ({
    outcome: "rejected",
    intent: await store.rejectDispatch(scope, claim.id, lease, errorCode),
    errorCode,
  });
  if (
    claim.binding.tool !== TOOL_ID ||
    claim.binding.action !== ACTION_ID ||
    claim.binding.targetId !== env.client.instanceKey ||
    claim.binding.argumentsSha256 !== argumentsSha256
  )
    return reject("BINDING_MISMATCH");
  const stored: string[] = [];
  for (const file of validated.footage) {
    const right = env.manifest.footage.find((f) => f.file === file);
    if (!right) return reject("FOOTAGE_NOT_RIGHTS_CLEARED");
    try {
      stored.push(await env.client.uploadMaterial(env.rightsRoot, right, claim.id));
    } catch (error) {
      const code =
        error instanceof ProviderContractError ? error.message : "MATERIAL_UPLOAD_FAILED";
      return reject(code.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120));
    }
  }
  let storedBgm: string | undefined;
  if (validated.backgroundAudioFile !== undefined) {
    const right = env.manifest.narration.find((n) => n.audioFile === validated.backgroundAudioFile);
    if (!right) return reject("BACKGROUND_AUDIO_NOT_RIGHTS_CLEARED");
    try {
      storedBgm = await env.client.uploadBackgroundAudio(env.rightsRoot, right, claim.id);
    } catch (error) {
      const code = error instanceof ProviderContractError ? error.message : "MUSIC_UPLOAD_FAILED";
      return reject(code.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120));
    }
  }
  const payload = env.client.buildPayload(validated, claim.id, stored, storedBgm);
  const result = await env.client.submit(claim.id, payload);
  if (result.kind === "accepted") {
    const intent = await store.acknowledgeDispatch(scope, claim.id, lease, result.providerJobId);
    return {
      outcome: "submitted",
      intent,
      providerJobId: result.providerJobId,
      payloadSha256: result.payloadSha256,
    };
  }
  if (result.kind === "rejected") return reject(`PROVIDER_REJECTED_${result.httpStatus}`);
  return {
    outcome: "uncertain",
    intent: await store.markDispatchUncertain(scope, claim.id, lease),
    reason: result.reason,
  };
}

/** Operator recovery for an uncertain intent: find the provider task by exact identity and
 * bind it. Returns false when nothing matching exists (still uncertain, never resubmitted). */
export async function recoverMoneyPrinterDispatch(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  intentId: string,
  request: MoneyPrinterRenderRequest,
  client: MoneyPrinterClient,
): Promise<{ recovered: boolean; providerJobId?: string }> {
  const intent = await store.getDispatch(scope, intentId);
  if (intent.binding.tool !== TOOL_ID || intent.binding.targetId !== client.instanceKey)
    throw new ProviderContractError("BINDING_MISMATCH");
  if (intent.status === "submitted" && intent.providerJobId)
    return { recovered: true, providerJobId: intent.providerJobId };
  if (intent.status !== "unknown") throw new ProviderContractError("NOT_RECOVERABLE");
  const found = await client.recoverByIdentity(intentId, {
    subject: request.subject,
    script: request.script,
  });
  if (!found) return { recovered: false };
  const bound = await store.bindRecoveredReceipt(scope, intentId, found);
  return { recovered: true, providerJobId: bound.providerJobId ?? found };
}

export interface IngestOptions {
  /** Root of the existing upload/artifact tree; files land under <root>/<tenantId>/<bundle>/. */
  uploadRoot: string;
  maxBytes?: number;
  /** Provider artifact paths as returned by reconciliation (e.g. /tasks/<id>/final-1.mp4). */
  artifactPaths: readonly string[];
  /** Task criterion the verify execution attests; defaults to the first artifact criterion. */
  criterionId?: string;
  /** Also complete the task with this evidence (requires every required criterion to be
   * evidenced by this attestation). Default false: completion is a separate product decision,
   * and the contract only lets evidence change together with a task transition. */
  completeTask?: boolean;
}

/** Download, quarantine, re-read, verify. Produces a verified owner-only artifact plus task
 * evidence, both bound to the succeeded producer execution. Idempotent per command key. */
export async function ingestMoneyPrinterArtifact(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  command: DurableCommand,
  intentId: string,
  client: MoneyPrinterClient,
  options: IngestOptions,
): Promise<{ artifactId: string; sha256: string; bytes: number; verified: boolean }> {
  CommandSchema.parse(command);
  assertScope(scope, command);
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const intent = await store.getDispatchForReconciliation(scope, intentId);
  if (
    intent.projectId !== command.projectId ||
    intent.binding.tool !== TOOL_ID ||
    intent.binding.targetId !== client.instanceKey ||
    !intent.providerJobId
  )
    throw new ProviderContractError("BINDING_MISMATCH");
  const jobId = intent.providerJobId;
  const records = await store.load(scope, intent.projectId);
  if (!records) throw new ProviderContractError("PROJECT_MISSING");
  const execution = records.find((r) => r.id === intent.executionId);
  if (execution?.kind !== "execution" || execution.status !== "succeeded")
    throw new ProviderContractError("PRODUCER_NOT_SUCCESSFUL");
  if (execution.providerJobId !== jobId) throw new ProviderContractError("RECEIPT_MISMATCH");
  const task = records.find((r) => r.id === execution.taskId);
  if (task?.kind !== "task") throw new ProviderContractError("TASK_MISSING");
  const criterion = options.criterionId
    ? task.criteria.find((c) => c.id === options.criterionId && c.kind === "artifact")
    : task.criteria.find((c) => c.kind === "artifact");
  if (!criterion) throw new ProviderContractError("ARTIFACT_CRITERION_MISSING");
  const finals = options.artifactPaths
    .map((p) => {
      const m = /\/tasks\/([a-f0-9-]{36})\/(final-\d{1,3}\.mp4)$/i.exec(p);
      return m && m[1].toLowerCase() === jobId ? m[2] : null;
    })
    .filter((v): v is string => v !== null);
  if (finals.length < 1) throw new ProviderContractError("NO_OWNED_FINAL_VIDEO");
  const fileName = finals[0];
  const bundle = `mpt-${execution.id}`;
  const tenantDir = resolve(options.uploadRoot, scope.tenantId);
  const dir = resolve(tenantDir, bundle);
  if (!isAbsolute(options.uploadRoot) || !dir.startsWith(tenantDir + sep))
    throw new ProviderContractError("PATH_ESCAPE");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const destination = join(dir, fileName);
  const storageKey = filesystemStorageKey(scope.tenantId, bundle, [fileName]);
  const artifactId = `${execution.id}.${fileName.replace(/\.mp4$/i, "")}`;
  return ingestVerifiedFile(store, scope, command, {
    intent,
    execution,
    task,
    criterion,
    records,
    destination,
    storageKey,
    bundle,
    fileName,
    artifactId,
    mediaType: "video/mp4",
    providerJobId: jobId,
    completeTask: options.completeTask,
    produce: (dest) => client.downloadArtifact(jobId, fileName, dest, maxBytes, intentId),
  });
}

export interface VerifiedFileInput {
  /** Producer context: a dispatch intent for provider work, or just the project for local work. */
  intent: Pick<DispatchIntent, "projectId">;
  execution: Extract<DurableRecord, { kind: "execution" }>;
  task: Extract<DurableRecord, { kind: "task" }>;
  criterion: Extract<DurableRecord, { kind: "task" }>["criteria"][number];
  records: readonly DurableRecord[];
  /** Absolute, already-contained destination path inside <uploadRoot>/<tenant>/<bundle>/. */
  destination: string;
  storageKey: string;
  bundle: string;
  fileName: string;
  artifactId: string;
  mediaType: string;
  providerJobId: string;
  completeTask?: boolean;
  /** Writes the bytes to `destination` (bounded) and returns their digest. Called only when no
   * artifact record exists yet; otherwise the stored file is re-hashed against the record. */
  produce: (destination: string) => Promise<{ sha256: string; bytes: number }>;
}

/** Shared quarantine -> independent re-read -> attest -> verified pipeline for any provider.
 * Every step is an idempotent, replay-safe commit keyed off `command.idempotencyKey`. */
export async function ingestVerifiedFile(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  command: DurableCommand,
  input: VerifiedFileInput,
): Promise<{ artifactId: string; sha256: string; bytes: number; verified: boolean }> {
  const {
    intent,
    execution,
    task,
    criterion,
    records,
    destination,
    storageKey,
    bundle,
    fileName,
    artifactId,
    mediaType,
    providerJobId: jobId,
    completeTask,
  } = input;
  const existing = records.find((r) => r.id === artifactId);
  let download: { sha256: string; bytes: number };
  if (existing?.kind === "artifact") {
    download = await hashFile(destination);
    if (download.sha256 !== existing.sha256 || download.bytes !== existing.bytes)
      throw new ProviderContractError("STORED_ARTIFACT_TAMPERED");
  } else {
    download = await input.produce(destination);
  }
  const now = Date.now();
  const artifact: DurableRecord =
    existing?.kind === "artifact"
      ? existing
      : {
          schemaVersion: 1,
          id: artifactId,
          tenantId: scope.tenantId,
          userId: scope.userId,
          version: 1,
          createdAt: now,
          updatedAt: now,
          kind: "artifact",
          projectId: intent.projectId,
          taskId: task.id,
          producerExecutionId: execution.id,
          sha256: download.sha256,
          bytes: download.bytes,
          mediaType,
          storageKey,
          locator: { workspace: scope.tenantId, bundle, relativePath: fileName },
          access: "owner",
          status: "quarantined",
        };
  if (existing?.kind !== "artifact")
    await store.commit({ ...command, idempotencyKey: `${command.idempotencyKey}.quarantine` }, [
      { record: artifact, expectedVersion: null },
    ]);
  if (artifact.kind === "artifact" && artifact.status === "verified")
    return { artifactId, sha256: artifact.sha256, bytes: artifact.bytes, verified: true };
  // Verify execution lifecycle (queued -> running -> succeeded) with an independent re-read of
  // the stored bytes while running. Every step is an idempotent, replay-safe commit.
  const snapshot = async () => {
    const current = (await store.load(scope, intent.projectId)) ?? [];
    const art = current.find((r) => r.id === artifactId);
    const tsk = current.find((r) => r.id === task.id);
    if (art?.kind !== "artifact" || tsk?.kind !== "task")
      throw new ProviderContractError("SNAPSHOT_CHANGED");
    return { current, art, tsk };
  };
  let { current, art, tsk } = await snapshot();
  const attempt =
    1 +
    current.reduce(
      (max, r) =>
        r.kind === "execution" &&
        r.operation === "verify" &&
        r.taskId === task.id &&
        r.criterionId === criterion.id &&
        !r.id.startsWith(`${execution.id}.verify.`)
          ? Math.max(max, r.attempt)
          : max,
      0,
    );
  const verifyId = `${execution.id}.verify`;
  const verifyKey = `${command.idempotencyKey}.verify`;
  let verifier = current.find((r) => r.id === verifyId);
  if (verifier !== undefined && verifier.kind !== "execution")
    throw new ProviderContractError("SNAPSHOT_CHANGED");
  if (!verifier) {
    const at = Math.max(Date.now(), art.createdAt);
    const created: DurableRecord = {
      schemaVersion: 1,
      id: verifyId,
      tenantId: scope.tenantId,
      userId: scope.userId,
      version: 1,
      createdAt: at,
      updatedAt: at,
      kind: "execution",
      projectId: intent.projectId,
      taskId: task.id,
      taskSpecVersion: tsk.specVersion,
      operation: "verify",
      criterionId: criterion.id,
      status: "queued",
      idempotencyKey: verifyKey,
      requestSha256: command.requestSha256,
      attempt,
      verifiedArtifactIds: [],
    };
    await store.commit({ ...command, idempotencyKey: `${verifyKey}.create` }, [
      { record: created, expectedVersion: null },
    ]);
    verifier = created;
  }
  if (verifier.status === "queued") {
    const at = Math.max(Date.now(), verifier.updatedAt);
    const running: DurableRecord = {
      ...verifier,
      version: verifier.version + 1,
      updatedAt: at,
      status: "running",
      startedAt: at,
    };
    await store.commit({ ...command, idempotencyKey: `${verifyKey}.start` }, [
      { record: running, expectedVersion: verifier.version },
    ]);
    verifier = running;
  }
  if (verifier.status === "succeeded") {
    const final = (await snapshot()).art;
    return {
      artifactId,
      sha256: final.sha256,
      bytes: final.bytes,
      verified: final.status === "verified",
    };
  }
  if (verifier.status !== "running") throw new ProviderContractError("VERIFIER_NOT_RUNNING");
  const reread = await hashFile(destination);
  if (reread.sha256 !== download.sha256 || reread.bytes !== download.bytes)
    throw new ProviderContractError("STORED_ARTIFACT_TAMPERED");
  ({ current, art, tsk } = await snapshot());
  const at = Math.max(Date.now(), verifier.updatedAt, art.createdAt);
  const report = sha(
    JSON.stringify({
      artifactId,
      sha256: reread.sha256,
      bytes: reread.bytes,
      providerJobId: jobId,
    }),
  );
  const attested: DurableRecord = {
    ...verifier,
    version: verifier.version + 1,
    updatedAt: at,
    status: "succeeded",
    endedAt: at,
    resultSha256: report,
    subjectSha256: reread.sha256,
    verifiedArtifactIds: [artifactId],
  };
  const verifiedArtifact: DurableRecord = {
    ...art,
    version: art.version + 1,
    updatedAt: at,
    status: "verified",
    verificationExecutionId: verifyId,
  };
  const evidence = tsk.evidence
    .filter((e) => e.criterionId !== criterion.id)
    .concat([
      {
        criterionId: criterion.id,
        verificationExecutionId: verifyId,
        artifactId,
        artifactSha256: reread.sha256,
      },
    ]);
  const mutations: { record: DurableRecord; expectedVersion: number | null }[] = [
    { record: attested, expectedVersion: verifier.version },
    { record: verifiedArtifact, expectedVersion: art.version },
  ];
  if (completeTask) {
    if (tsk.status !== "running") throw new ProviderContractError("TASK_NOT_RUNNING");
    const covered = tsk.criteria
      .filter((c) => c.required)
      .every((c) => evidence.some((e) => e.criterionId === c.id));
    if (!covered) throw new ProviderContractError("MANDATORY_EVIDENCE_MISSING");
    mutations.push({
      record: { ...tsk, version: tsk.version + 1, updatedAt: at, status: "completed", evidence },
      expectedVersion: tsk.version,
    });
  }
  await store.commit({ ...command, idempotencyKey: `${verifyKey}.attest` }, mutations);
  return { artifactId, sha256: reread.sha256, bytes: reread.bytes, verified: true };
}

export async function hashFile(file: string): Promise<{ sha256: string; bytes: number }> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ProviderContractError("ARTIFACT_NOT_REGULAR");
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { sha256: hash.digest("hex"), bytes };
  } finally {
    await handle.close();
  }
}
