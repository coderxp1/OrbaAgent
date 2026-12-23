/**
 * Narrated video: compose a verified MPT visual bed + a verified Orba Voice dialogue into one
 * MP4 with mixed audio, speaker-labelled burned-in subtitles and optional cleared music.
 *
 * Why this exists: the installed MoneyPrinterTurbo API cannot accept narration audio over HTTP
 * (`custom_audio_file` must already live in the server-assigned task directory and the only
 * custom-audio subtitle path downloads Whisper), and MPT must not be modified. So MPT renders only
 * the rights-cleared footage bed (silent, no subtitles) and Orba performs the final, deterministic
 * composition locally from artifacts that have already passed verification.
 *
 * Guarantees:
 * - inputs are re-hashed against their verified artifact records right before use;
 * - the dialogue timeline defines time: subtitles and audio are exact, the bed is looped/trimmed;
 * - ffmpeg is a separate process with an argument vector (no shell), a timeout and a temp output;
 * - the output is probed (container duration vs expected) before it enters quarantine -> verified;
 * - the compose execution is a first-class durable execution (queued/running/succeeded/failed),
 *   so a failed compose can never look like a completed video job.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  type DurableCommand,
  type DurableRecord,
  type PrincipalScope,
  filesystemStorageKey,
} from "@orbaagent/shared/durable-contracts";
import {
  ProviderContractError,
  type RightsManifest,
  ingestVerifiedFile,
} from "./moneyPrinterProvider.js";
import type { TimelineEntry } from "./orbaVoiceProvider.js";
import type { SqliteProjectStore } from "./sqliteStore.js";

const execFileAsync = promisify(execFile);
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const NARRATED_FILE = "narrated.mp4";
export const NARRATED_CRITERION = "narrated";
export const DIALOGUE_CRITERION = "dialogue";
export const VIDEO_CRITERION = "video";
const MAX_COMPOSE_ATTEMPTS = 3;
const DURATION_TOLERANCE_SECONDS = 0.35;

/* --------------------------------- spec ----------------------------------- */

export interface ComposeSpec {
  /** Silence kept after the last line so the video does not cut on the final word. */
  tailSeconds: number;
  subtitles: boolean;
  speakerLabels: boolean;
  /** Manifest `narration[].audioFile` used as background music, or undefined for none. */
  backgroundAudioFile?: string;
  /** Linear gain applied to the music under the dialogue. */
  musicVolume: number;
  fontFileName: string;
}

export function validateComposeSpec(input: unknown, manifest: RightsManifest): ComposeSpec {
  if (!isObject(input)) throw new ProviderContractError("COMPOSE_SPEC_INVALID");
  const tailSeconds = input.tailSeconds === undefined ? 0.6 : input.tailSeconds;
  if (typeof tailSeconds !== "number" || !(tailSeconds >= 0 && tailSeconds <= 5))
    throw new ProviderContractError("COMPOSE_TAIL_INVALID");
  const subtitles = input.subtitles === undefined ? true : input.subtitles;
  const speakerLabels = input.speakerLabels === undefined ? true : input.speakerLabels;
  if (typeof subtitles !== "boolean" || typeof speakerLabels !== "boolean")
    throw new ProviderContractError("COMPOSE_SUBTITLES_INVALID");
  const musicVolume = input.musicVolume === undefined ? 0.15 : input.musicVolume;
  if (typeof musicVolume !== "number" || !(musicVolume >= 0 && musicVolume <= 0.5))
    throw new ProviderContractError("COMPOSE_MUSIC_VOLUME_INVALID");
  let backgroundAudioFile: string | undefined;
  if (input.backgroundAudioFile !== undefined && input.backgroundAudioFile !== null) {
    if (typeof input.backgroundAudioFile !== "string")
      throw new ProviderContractError("COMPOSE_MUSIC_INVALID");
    const right = manifest.narration.find((n) => n.audioFile === input.backgroundAudioFile);
    if (!right) throw new ProviderContractError("BACKGROUND_AUDIO_NOT_RIGHTS_CLEARED");
    backgroundAudioFile = right.audioFile;
  }
  const fontFileName =
    input.fontFileName === undefined ? manifest.fonts[0]?.fileName : input.fontFileName;
  if (typeof fontFileName !== "string" || !manifest.fonts.some((f) => f.fileName === fontFileName))
    throw new ProviderContractError("FONT_NOT_RIGHTS_CLEARED");
  return {
    tailSeconds: Math.round(tailSeconds * 1000) / 1000,
    subtitles,
    speakerLabels,
    backgroundAudioFile,
    musicVolume: Math.round(musicVolume * 1000) / 1000,
    fontFileName,
  };
}

export const composeSpecSha256 = (spec: ComposeSpec) =>
  sha(
    JSON.stringify({
      tailSeconds: spec.tailSeconds,
      subtitles: spec.subtitles,
      speakerLabels: spec.speakerLabels,
      backgroundAudioFile: spec.backgroundAudioFile ?? null,
      musicVolume: spec.musicVolume,
      fontFileName: spec.fontFileName,
    }),
  );

/* ------------------------------- subtitles -------------------------------- */

function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const r = ms % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

/** Split a line into cues of at most ~`maxChars` on word boundaries, time-sliced by length. */
function splitCue(text: string, maxChars: number): string[] {
  const words = text.split(" ");
  const chunks: string[] = [];
  let current = "";
  for (const word of words) {
    if (current && current.length + 1 + word.length > maxChars) {
      chunks.push(current);
      current = word;
    } else current = current ? `${current} ${word}` : word;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** SRT cues derived from the exact dialogue timeline (no speech recognition involved). */
export function srtFromTimeline(
  timeline: readonly TimelineEntry[],
  options: { speakerLabels?: boolean; maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 64;
  const label = (speaker: string) =>
    options.speakerLabels === false ? "" : `${speaker.replace(/[_-]+/g, " ").toUpperCase()}: `;
  const cues: string[] = [];
  let n = 1;
  for (const line of timeline) {
    const chunks = splitCue(line.text, maxChars);
    const total = chunks.reduce((a, c) => a + c.length, 0) || 1;
    let at = line.startSeconds;
    chunks.forEach((chunk, i) => {
      const share = ((line.endSeconds - line.startSeconds) * chunk.length) / total;
      const end = i === chunks.length - 1 ? line.endSeconds : at + share;
      const text = `${i === 0 ? label(line.speaker) : ""}${chunk}`.replace(/\r?\n/g, " ");
      cues.push(`${n}\n${srtTime(at)} --> ${srtTime(end)}\n${text}\n`);
      n += 1;
      at = end;
    });
  }
  return `${cues.join("\n")}\n`;
}

/* ------------------------------ font + mp4 probes ------------------------- */

/** Family name (name ID 1) from a TrueType/OpenType `name` table; null when unreadable. */
export function ttfFamilyName(font: Buffer): string | null {
  try {
    const tag = font.readUInt32BE(0);
    let offset = 0;
    if (tag === 0x74746366) offset = font.readUInt32BE(12); // 'ttcf': first font
    const numTables = font.readUInt16BE(offset + 4);
    for (let i = 0; i < numTables; i += 1) {
      const rec = offset + 12 + i * 16;
      if (font.toString("ascii", rec, rec + 4) !== "name") continue;
      const tableOffset = font.readUInt32BE(rec + 8);
      const count = font.readUInt16BE(tableOffset + 2);
      const stringOffset = tableOffset + font.readUInt16BE(tableOffset + 4);
      let fallback: string | null = null;
      for (let j = 0; j < count; j += 1) {
        const r = tableOffset + 6 + j * 12;
        const platform = font.readUInt16BE(r);
        const nameId = font.readUInt16BE(r + 6);
        const length = font.readUInt16BE(r + 8);
        const start = stringOffset + font.readUInt16BE(r + 10);
        if (nameId !== 1 || start + length > font.length) continue;
        if (platform === 3 || platform === 0) {
          const utf16 = font.subarray(start, start + length);
          const swapped = Buffer.alloc(utf16.length);
          for (let k = 0; k + 1 < utf16.length; k += 2) {
            swapped[k] = utf16[k + 1];
            swapped[k + 1] = utf16[k];
          }
          return swapped.toString("utf16le").replace(/\0/g, "");
        }
        if (platform === 1 && fallback === null)
          fallback = font.toString("latin1", start, start + length);
      }
      return fallback;
    }
  } catch {
    return null;
  }
  return null;
}

/** Container duration from the `moov/mvhd` box (seconds); throws when not a probeable MP4. */
export function mp4DurationSeconds(file: Buffer): number {
  const walk = (start: number, end: number): number | null => {
    let offset = start;
    while (offset + 8 <= end) {
      let size = file.readUInt32BE(offset);
      const type = file.toString("ascii", offset + 4, offset + 8);
      let header = 8;
      if (size === 1) {
        size = Number(file.readBigUInt64BE(offset + 8));
        header = 16;
      } else if (size === 0) size = end - offset;
      if (size < header || offset + size > end) return null;
      if (type === "moov") {
        const inner = walk(offset + header, offset + size);
        if (inner !== null) return inner;
      }
      if (type === "mvhd") {
        const version = file[offset + header];
        if (version === 1) {
          const timescale = file.readUInt32BE(offset + header + 20);
          const duration = Number(file.readBigUInt64BE(offset + header + 24));
          return timescale > 0 ? duration / timescale : null;
        }
        const timescale = file.readUInt32BE(offset + header + 12);
        const duration = file.readUInt32BE(offset + header + 16);
        return timescale > 0 ? duration / timescale : null;
      }
      offset += size;
    }
    return null;
  };
  if (file.length < 16 || file.toString("ascii", 4, 8) !== "ftyp")
    throw new ProviderContractError("COMPOSE_OUTPUT_NOT_MP4");
  const duration = walk(0, file.length);
  if (duration === null || !Number.isFinite(duration))
    throw new ProviderContractError("COMPOSE_OUTPUT_UNPROBEABLE");
  return duration;
}

/* -------------------------------- ffmpeg ---------------------------------- */

export interface ComposeInputs {
  ffmpegBin: string;
  videoFile: string;
  dialogueFile: string;
  srtFile?: string;
  fontsDir?: string;
  fontFamily?: string;
  musicFile?: string;
  musicVolume: number;
  durationSeconds: number;
  destination: string;
  timeoutMs?: number;
}

function escapeFilterPath(path: string): string {
  // libass filter option syntax: escape backslash, colon, quote and brackets.
  return path
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/[[\]]/g, "\\$&");
}

export function buildFfmpegArgs(input: ComposeInputs): string[] {
  const D = input.durationSeconds.toFixed(3);
  const args: string[] = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
  // 0: visual bed, looped so it always covers the dialogue, then trimmed to D.
  args.push("-stream_loop", "-1", "-t", D, "-i", input.videoFile);
  // 1: dialogue (exact timeline).
  args.push("-i", input.dialogueFile);
  // 2: optional music, looped.
  if (input.musicFile) args.push("-stream_loop", "-1", "-t", D, "-i", input.musicFile);
  const video: string[] = [`[0:v]trim=0:${D},setpts=PTS-STARTPTS`];
  if (input.srtFile) {
    const style = [
      "Alignment=2",
      "MarginV=48",
      "Outline=2",
      "Shadow=0",
      "BorderStyle=1",
      "Fontsize=14",
      "PrimaryColour=&H00FFFFFF",
      "OutlineColour=&H00000000",
    ];
    if (input.fontFamily) style.unshift(`FontName=${input.fontFamily.replace(/[,'\\]/g, "")}`);
    const opts = [`filename='${escapeFilterPath(input.srtFile)}'`];
    if (input.fontsDir) opts.push(`fontsdir='${escapeFilterPath(input.fontsDir)}'`);
    opts.push(`force_style='${style.join(",")}'`);
    video.push(`subtitles=${opts.join(":")}`);
  }
  video.push("format=yuv420p[v]");
  const audio: string[] = [];
  if (input.musicFile) {
    audio.push(
      `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur=${D},atrim=0:${D}[d]`,
    );
    audio.push(
      `[2:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${input.musicVolume.toFixed(3)},atrim=0:${D},afade=t=out:st=${Math.max(0, input.durationSeconds - 1.5).toFixed(3)}:d=1.5[m]`,
    );
    audio.push("[d][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]");
  } else {
    audio.push(
      `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_dur=${D},atrim=0:${D}[a]`,
    );
  }
  args.push("-filter_complex", `${video.join(",")};${audio.join(";")}`);
  args.push("-map", "[v]", "-map", "[a]");
  args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-r", "30");
  args.push("-c:a", "aac", "-b:a", "160k", "-ar", "48000");
  args.push("-t", D, "-movflags", "+faststart", "-f", "mp4", input.destination);
  return args;
}

/** Run ffmpeg into a temp file next to the destination, probe, then atomically move. */
export async function composeNarratedVideo(
  input: ComposeInputs,
): Promise<{ sha256: string; bytes: number; durationSeconds: number }> {
  if (!isAbsolute(input.ffmpegBin)) throw new ProviderContractError("FFMPEG_BIN_INVALID");
  await stat(input.ffmpegBin).catch(() => {
    throw new ProviderContractError("FFMPEG_BIN_MISSING");
  });
  const temp = `${input.destination}.${process.pid}.${Date.now()}.part.mp4`;
  const args = buildFfmpegArgs({ ...input, destination: temp });
  try {
    await execFileAsync(input.ffmpegBin, args, {
      timeout: input.timeoutMs ?? 10 * 60 * 1000,
      maxBuffer: 1024 * 1024,
      env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", LANG: "C" },
      windowsHide: true,
    });
    const bytes = await readFile(temp);
    const durationSeconds = mp4DurationSeconds(bytes);
    if (Math.abs(durationSeconds - input.durationSeconds) > DURATION_TOLERANCE_SECONDS)
      throw new ProviderContractError("COMPOSE_DURATION_MISMATCH");
    await rename(temp, input.destination);
    return { sha256: sha(bytes), bytes: bytes.length, durationSeconds };
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    if (error instanceof ProviderContractError) throw error;
    throw new ProviderContractError("COMPOSE_FFMPEG_FAILED");
  }
}

/* ----------------------------- store orchestration ------------------------- */

export interface ComposeEnvironment {
  manifest: RightsManifest;
  rightsRoot: string;
  uploadRoot: string;
  ffmpegBin: string;
  /** Directory holding the manifest fonts (copies made by the rights generator). */
  fontsDir: string;
  timeoutMs?: number;
}

export type ComposeOutcome =
  | { outcome: "not_ready"; reason: string }
  | { outcome: "already_done"; artifactId: string }
  | {
      outcome: "composed";
      artifactId: string;
      sha256: string;
      bytes: number;
      durationSeconds: number;
      verified: boolean;
    }
  | { outcome: "failed"; errorCode: string; attempt: number }
  | { outcome: "exhausted"; errorCode: string };

type Task = Extract<DurableRecord, { kind: "task" }>;
type Execution = Extract<DurableRecord, { kind: "execution" }>;
type Artifact = Extract<DurableRecord, { kind: "artifact" }>;

function artifactPath(uploadRoot: string, scope: PrincipalScope, artifact: Artifact): string {
  const locator = artifact.locator;
  if (!locator || locator.workspace !== scope.tenantId)
    throw new ProviderContractError("ARTIFACT_LOCATOR_MISSING");
  const tenantDir = resolve(uploadRoot, scope.tenantId);
  const file = resolve(tenantDir, locator.bundle, locator.relativePath);
  if (!file.startsWith(tenantDir + sep)) throw new ProviderContractError("PATH_ESCAPE");
  return file;
}

async function verifiedInput(
  uploadRoot: string,
  scope: PrincipalScope,
  artifact: Artifact,
): Promise<{ path: string; bytes: Buffer }> {
  const path = artifactPath(uploadRoot, scope, artifact);
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== artifact.bytes)
      throw new ProviderContractError("COMPOSE_INPUT_TAMPERED");
    const bytes = Buffer.alloc(info.size);
    await handle.read(bytes, 0, info.size, 0);
    if (sha(bytes) !== artifact.sha256) throw new ProviderContractError("COMPOSE_INPUT_TAMPERED");
    return { path, bytes };
  } finally {
    await handle.close();
  }
}

async function manifestFile(
  root: string,
  sub: string,
  name: string,
  expectedSha256: string | undefined,
): Promise<string> {
  const file = resolve(root, sub, name);
  if (!file.startsWith(resolve(root, sub) + sep)) throw new ProviderContractError("PATH_ESCAPE");
  const bytes = await readFile(file).catch(() => {
    throw new ProviderContractError("RIGHTS_FILE_MISSING");
  });
  if (expectedSha256 && sha(bytes) !== expectedSha256)
    throw new ProviderContractError("RIGHTS_FILE_TAMPERED");
  return file;
}

/** Advance the compose task of a narrated project. Idempotent; never touches a provider. */
export async function composeNarratedProject(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  command: DurableCommand,
  projectId: string,
  spec: ComposeSpec,
  env: ComposeEnvironment,
): Promise<ComposeOutcome> {
  const records = await store.load(scope, projectId);
  if (!records) throw new ProviderContractError("PROJECT_MISSING");
  const tasks = records.filter((r): r is Task => r.kind === "task");
  const byCriterion = (id: string) => tasks.find((t) => t.criteria.some((c) => c.id === id));
  const dialogueTask = byCriterion(DIALOGUE_CRITERION);
  const videoTask = byCriterion(VIDEO_CRITERION);
  const composeTask = byCriterion(NARRATED_CRITERION);
  if (!dialogueTask || !videoTask || !composeTask)
    throw new ProviderContractError("NARRATED_TASKS_MISSING");
  const criterion = composeTask.criteria.find((c) => c.id === NARRATED_CRITERION);
  if (!criterion) throw new ProviderContractError("ARTIFACT_CRITERION_MISSING");
  const verifiedFor = (task: Task): Artifact | undefined =>
    records.find(
      (r): r is Artifact =>
        r.kind === "artifact" && r.taskId === task.id && r.status === "verified",
    );
  const dialogueArtifact = verifiedFor(dialogueTask);
  const videoArtifact = verifiedFor(videoTask);
  if (dialogueTask.status !== "completed" || !dialogueArtifact)
    return { outcome: "not_ready", reason: "DIALOGUE_NOT_VERIFIED" };
  if (videoTask.status !== "completed" || !videoArtifact)
    return { outcome: "not_ready", reason: "VIDEO_NOT_VERIFIED" };

  const existingArtifact = verifiedFor(composeTask);
  if (existingArtifact && composeTask.status === "completed")
    return { outcome: "already_done", artifactId: existingArtifact.id };

  const executions = records
    .filter(
      (r): r is Execution =>
        r.kind === "execution" && r.taskId === composeTask.id && r.operation === "execute",
    )
    .sort((a, b) => a.attempt - b.attempt);
  let execution = executions.at(-1);
  if (!execution) throw new ProviderContractError("COMPOSE_EXECUTION_MISSING");
  if (execution.status === "failed" || execution.status === "cancelled") {
    if (execution.attempt >= MAX_COMPOSE_ATTEMPTS)
      return { outcome: "exhausted", errorCode: execution.errorCode ?? "COMPOSE_FAILED" };
    // Local, deterministic and side-effect free: a bounded retry is safe.
    const now = Date.now();
    const next: Execution = {
      schemaVersion: 1,
      id: `${composeTask.id}.e${execution.attempt + 1}`,
      tenantId: scope.tenantId,
      userId: scope.userId,
      version: 1,
      createdAt: now,
      updatedAt: now,
      kind: "execution",
      projectId,
      taskId: composeTask.id,
      taskSpecVersion: composeTask.specVersion,
      operation: "execute",
      status: "queued",
      idempotencyKey: `${composeTask.id}.compose.${execution.attempt + 1}`,
      requestSha256: execution.requestSha256,
      attempt: execution.attempt + 1,
      verifiedArtifactIds: [],
    };
    await store.commit(
      { ...command, idempotencyKey: `${command.idempotencyKey}.retry.${next.attempt}` },
      [{ record: next, expectedVersion: null }],
    );
    execution = next;
  }
  const bundle = `narrated-${execution.id}`;
  const tenantDir = resolve(env.uploadRoot, scope.tenantId);
  const dir = resolve(tenantDir, bundle);
  if (!isAbsolute(env.uploadRoot) || !dir.startsWith(tenantDir + sep))
    throw new ProviderContractError("PATH_ESCAPE");
  const destination = join(dir, NARRATED_FILE);
  const jobId = `compose-${sha(
    JSON.stringify({
      dialogue: dialogueArtifact.sha256,
      video: videoArtifact.sha256,
      spec: composeSpecSha256(spec),
    }),
  )}`;

  const fail = async (current: Execution, errorCode: string): Promise<ComposeOutcome> => {
    const now = Date.now();
    await store.commit(
      { ...command, idempotencyKey: `${command.idempotencyKey}.fail.${current.attempt}` },
      [
        {
          record: {
            ...current,
            version: current.version + 1,
            updatedAt: now,
            endedAt: now,
            status: "failed",
            errorCode,
          },
          expectedVersion: current.version,
        },
      ],
    );
    return { outcome: "failed", errorCode, attempt: current.attempt };
  };

  if (execution.status === "queued") {
    const now = Date.now();
    const running: Execution = {
      ...execution,
      version: execution.version + 1,
      updatedAt: now,
      startedAt: now,
      status: "running",
      providerJobId: jobId,
    };
    await store.commit(
      { ...command, idempotencyKey: `${command.idempotencyKey}.start.${execution.attempt}` },
      [{ record: running, expectedVersion: execution.version }],
    );
    execution = running;
  }
  if (execution.status === "running") {
    try {
      const [dialogue, video] = await Promise.all([
        verifiedInput(env.uploadRoot, scope, dialogueArtifact),
        verifiedInput(env.uploadRoot, scope, videoArtifact),
      ]);
      // Timeline sidecar written by the voice provider next to the verified dialogue.
      const timelineText = await readFile(join(dialogue.path, "..", "dialogue.json"), "utf8").catch(
        () => {
          throw new ProviderContractError("DIALOGUE_TIMELINE_MISSING");
        },
      );
      const timeline = JSON.parse(timelineText) as {
        dialogueSha256?: string;
        lines?: TimelineEntry[];
      };
      if (
        timeline.dialogueSha256 !== dialogueArtifact.sha256 ||
        !Array.isArray(timeline.lines) ||
        timeline.lines.length < 1
      )
        throw new ProviderContractError("DIALOGUE_TIMELINE_MISMATCH");
      const durationSeconds =
        Math.round(((timeline.lines.at(-1)?.endSeconds ?? 0) + spec.tailSeconds) * 1000) / 1000;
      if (!(durationSeconds > 0.5)) throw new ProviderContractError("DIALOGUE_TIMELINE_MISMATCH");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      let srtFile: string | undefined;
      let fontFamily: string | undefined;
      if (spec.subtitles) {
        srtFile = join(dir, "narrated.srt");
        const fontRight = env.manifest.fonts.find((f) => f.fileName === spec.fontFileName);
        const fontPath = await manifestFile(
          env.fontsDir,
          ".",
          spec.fontFileName,
          fontRight?.sha256,
        );
        fontFamily = ttfFamilyName(await readFile(fontPath)) ?? undefined;
        await writeFile(
          srtFile,
          srtFromTimeline(timeline.lines, { speakerLabels: spec.speakerLabels }),
          { mode: 0o600 },
        );
      }
      let musicFile: string | undefined;
      if (spec.backgroundAudioFile) {
        const right = env.manifest.narration.find((n) => n.audioFile === spec.backgroundAudioFile);
        if (!right?.audioFile)
          throw new ProviderContractError("BACKGROUND_AUDIO_NOT_RIGHTS_CLEARED");
        musicFile = await manifestFile(env.rightsRoot, "narration", right.audioFile, right.sha256);
      }
      const produced = await composeNarratedVideo({
        ffmpegBin: env.ffmpegBin,
        videoFile: video.path,
        dialogueFile: dialogue.path,
        srtFile,
        fontsDir: spec.subtitles ? env.fontsDir : undefined,
        fontFamily,
        musicFile,
        musicVolume: spec.musicVolume,
        durationSeconds,
        destination,
        timeoutMs: env.timeoutMs,
      });
      const now = Date.now();
      const succeeded: Execution = {
        ...execution,
        version: execution.version + 1,
        updatedAt: now,
        endedAt: now,
        status: "succeeded",
        resultSha256: produced.sha256,
      };
      await store.commit(
        { ...command, idempotencyKey: `${command.idempotencyKey}.succeed.${execution.attempt}` },
        [{ record: succeeded, expectedVersion: execution.version }],
      );
      execution = succeeded;
    } catch (error) {
      const code = error instanceof ProviderContractError ? error.message : "COMPOSE_FAILED";
      return fail(execution, code.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120));
    }
  }
  if (execution.status !== "succeeded") throw new ProviderContractError("COMPOSE_STATE_INVALID");
  const refreshed = (await store.load(scope, projectId)) ?? records;
  const ingest = await ingestVerifiedFile(
    store,
    scope,
    { ...command, idempotencyKey: `${command.idempotencyKey}.ingest.${execution.attempt}` },
    {
      intent: { projectId },
      execution,
      task: composeTask,
      criterion,
      records: refreshed,
      destination,
      storageKey: filesystemStorageKey(scope.tenantId, bundle, [NARRATED_FILE]),
      bundle,
      fileName: NARRATED_FILE,
      artifactId: `${execution.id}.narrated`,
      mediaType: "video/mp4",
      providerJobId: jobId,
      completeTask: true,
      // The file was produced by this same execution; re-hash it rather than regenerate.
      produce: async (dest) => {
        const bytes = await readFile(dest);
        return { sha256: sha(bytes), bytes: bytes.length };
      },
    },
  );
  const probe = mp4DurationSeconds(await readFile(destination));
  return {
    outcome: "composed",
    artifactId: ingest.artifactId,
    sha256: ingest.sha256,
    bytes: ingest.bytes,
    durationSeconds: probe,
    verified: ingest.verified,
  };
}
