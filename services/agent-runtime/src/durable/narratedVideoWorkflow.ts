/**
 * Narrated video workflow: one owner-visible project that combines
 *   t1  dialogue  (Orba Voice, approval a1 -> execution e1)
 *   t2  video bed (MoneyPrinterTurbo, approval a2 -> execution e2)
 *   t3  narrated  (local compose, execution t3.e1.. , no provider)
 * Approvals are decided through the existing per-tool routes; `syncNarratedProject` advances
 * both provider legs with their own sync functions and then composes once both are verified.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type {
  ApprovalBinding,
  DurableCommand,
  DurableRecord,
  PrincipalScope,
} from "@orbaagent/shared/durable-contracts";
import {
  ACTION_ID,
  ProviderContractError,
  type RightsManifest,
  TOOL_ID,
  renderRequestSha256,
} from "./moneyPrinterProvider.js";
import {
  type ComposeEnvironment,
  type ComposeOutcome,
  type ComposeSpec,
  DIALOGUE_CRITERION,
  NARRATED_CRITERION,
  VIDEO_CRITERION,
  composeNarratedProject,
  composeSpecSha256,
  validateComposeSpec,
} from "./narratedVideoProvider.js";
import {
  VOICE_ACTION_ID,
  VOICE_TOOL_ID,
  dialogueRequestSha256,
  validateDialogueRequest,
} from "./orbaVoiceProvider.js";
import type { SqliteProjectStore } from "./sqliteStore.js";
import {
  type SyncResult,
  type VideoWorkflowEnv,
  VideoWorkflowError,
  renderRequestFromInput,
  syncVideoProject,
} from "./videoWorkflow.js";
import {
  type DialogueSyncResult,
  type VoiceWorkflowEnv,
  syncDialogueProject,
} from "./voiceWorkflow.js";

export {
  composeNarratedVideo,
  mp4DurationSeconds,
  srtFromTimeline,
} from "./narratedVideoProvider.js";
export type { ComposeEnvironment, ComposeSpec } from "./narratedVideoProvider.js";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const NARRATED_PREFIX = "narrated-";

export class NarratedWorkflowError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: 400 | 404 | 409 | 503 = 400,
  ) {
    super(code);
  }
}

export interface NarratedWorkflowEnv {
  voice: VoiceWorkflowEnv;
  video: VideoWorkflowEnv;
  compose: ComposeEnvironment;
  now?: () => number;
}

export interface NarratedRequestResult {
  projectId: string;
  tasks: { dialogue: string; video: string; narrated: string };
  approvals: { voice: { id: string; version: number }; video: { id: string; version: number } };
  argumentsSha256: { voice: string; video: string; compose: string };
  summary: {
    title: string;
    lineCount: number;
    speakers: string[];
    aspect: string;
    subtitles: boolean;
    backgroundAudioFile: string | null;
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const command = (
  scope: PrincipalScope,
  projectId: string,
  key: string,
  payload: unknown,
): DurableCommand => ({
  ...scope,
  projectId,
  idempotencyKey: key,
  requestSha256: sha(JSON.stringify(payload)),
});

function requestFile(root: string, scope: PrincipalScope, projectId: string): string {
  if (!isAbsolute(root)) throw new NarratedWorkflowError("REQUEST_ROOT_INVALID", 503);
  if (!ID.test(projectId) || !ID.test(scope.tenantId))
    throw new NarratedWorkflowError("INVALID_REQUEST");
  const file = resolve(root, scope.tenantId, `${projectId}.json`);
  if (!file.startsWith(resolve(root) + sep)) throw new NarratedWorkflowError("PATH_ESCAPE");
  return file;
}

/** Shape the user's form input into the three bound requests. Only user text is accepted; every
 * asset, voice and font comes from the rights manifest. */
export function narratedRequestsFromInput(input: unknown, manifest: RightsManifest) {
  if (!isObject(input)) throw new NarratedWorkflowError("INVALID_REQUEST");
  const wrap = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof ProviderContractError || error instanceof VideoWorkflowError)
        throw new NarratedWorkflowError(error.message);
      throw error;
    }
  };
  const dialogue = wrap(() =>
    validateDialogueRequest(
      { title: input.title, lines: input.lines, pauseMs: input.pauseMs, seed: input.seed },
      manifest,
    ),
  );
  const script = dialogue.lines.map((l) => l.text).join(" ");
  const subject = dialogue.title.replace(/[[\]]/g, "").trim() || "Narrated dialogue";
  const render = wrap(() =>
    renderRequestFromInput({ subject, script, aspect: input.aspect, subtitles: false }, manifest, {
      backgroundAudio: false,
    }),
  );
  let backgroundAudioFile: string | undefined;
  if (input.music === true)
    backgroundAudioFile = manifest.narration.find((n) => n.audioFile)?.audioFile;
  else if (typeof input.music === "string") backgroundAudioFile = input.music;
  else if (input.music !== undefined && input.music !== false && input.music !== null)
    throw new NarratedWorkflowError("INVALID_MUSIC");
  const compose = wrap(() =>
    validateComposeSpec(
      {
        tailSeconds: input.tailSeconds,
        subtitles: input.subtitles,
        speakerLabels: input.speakerLabels,
        backgroundAudioFile,
        musicVolume: input.musicVolume,
      },
      manifest,
    ),
  );
  return { dialogue, render, compose };
}

async function loadCompose(
  env: NarratedWorkflowEnv,
  scope: PrincipalScope,
  projectId: string,
  expectedSha256: string,
): Promise<ComposeSpec> {
  const text = await readFile(requestFile(env.video.requestRoot, scope, projectId), "utf8").catch(
    () => null,
  );
  if (text === null) throw new NarratedWorkflowError("REQUEST_MISSING", 409);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NarratedWorkflowError("REQUEST_CORRUPT", 409);
  }
  if (!isObject(parsed) || parsed.userId !== scope.userId || !isObject(parsed.compose))
    throw new NarratedWorkflowError("REQUEST_SCOPE_MISMATCH", 404);
  let spec: ComposeSpec;
  try {
    spec = validateComposeSpec(parsed.compose, env.compose.manifest);
  } catch (error) {
    if (error instanceof ProviderContractError) throw new NarratedWorkflowError(error.message, 409);
    throw error;
  }
  if (composeSpecSha256(spec) !== expectedSha256)
    throw new NarratedWorkflowError("REQUEST_BINDING_MISMATCH", 409);
  return spec;
}

/** Create the durable project. Nothing is sent to any provider here. */
export async function createNarratedRequest(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: NarratedWorkflowEnv,
  input: unknown,
): Promise<NarratedRequestResult> {
  const { dialogue, render, compose } = narratedRequestsFromInput(input, env.compose.manifest);
  const voiceSha = dialogueRequestSha256(dialogue);
  const videoSha = renderRequestSha256(render);
  const composeSha = composeSpecSha256(compose);
  const now = env.now?.() ?? Date.now();
  const projectId = `${NARRATED_PREFIX}${randomUUID()}`;
  const t = { dialogue: `${projectId}.t1`, video: `${projectId}.t2`, narrated: `${projectId}.t3` };
  const e = { dialogue: `${projectId}.e1`, video: `${projectId}.e2`, narrated: `${t.narrated}.e1` };
  const a = { voice: `${projectId}.a1`, video: `${projectId}.a2` };
  const base = {
    tenantId: scope.tenantId,
    userId: scope.userId,
    schemaVersion: 1 as const,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const binding = (
    tool: string,
    action: string,
    taskId: string,
    executionId: string,
    targetId: string,
    argumentsSha256: string,
    policyVersion: string,
  ): ApprovalBinding => ({
    tenantId: scope.tenantId,
    userId: scope.userId,
    projectId,
    taskId,
    executionId,
    tool,
    action,
    targetId,
    targetVersion: 1,
    argumentsSha256,
    policyVersion,
  });
  const task = (id: string, criterionId: string, description: string): DurableRecord => ({
    ...base,
    kind: "task",
    id,
    projectId,
    specVersion: 1,
    status: "pending",
    criteria: [{ id: criterionId, description, kind: "artifact", required: true }],
    evidence: [],
  });
  const execution = (
    id: string,
    taskId: string,
    key: string,
    requestSha256: string,
  ): DurableRecord => ({
    ...base,
    kind: "execution",
    id,
    projectId,
    taskId,
    taskSpecVersion: 1,
    operation: "execute",
    status: "queued",
    idempotencyKey: key,
    requestSha256,
    attempt: 1,
    verifiedArtifactIds: [],
  });
  const records: DurableRecord[] = [
    {
      ...base,
      kind: "project",
      id: projectId,
      title: `Narrated video: ${dialogue.title}`.slice(0, 200),
      status: "draft",
      taskIds: [t.dialogue, t.video, t.narrated],
      requiredTaskIds: [t.dialogue, t.video, t.narrated],
    },
    task(t.dialogue, DIALOGUE_CRITERION, "Verified WAV dialogue from rights-cleared preset voices"),
    task(
      t.video,
      VIDEO_CRITERION,
      "Verified silent visual bed rendered from rights-cleared footage",
    ),
    task(
      t.narrated,
      NARRATED_CRITERION,
      "Verified narrated MP4: bed + dialogue + subtitles (+ cleared music)",
    ),
    execution(e.dialogue, t.dialogue, `${projectId}.synthesize`, voiceSha),
    execution(e.video, t.video, `${projectId}.render`, videoSha),
    execution(e.narrated, t.narrated, `${t.narrated}.compose.1`, composeSha),
    {
      ...base,
      kind: "approval",
      id: a.voice,
      binding: binding(
        VOICE_TOOL_ID,
        VOICE_ACTION_ID,
        t.dialogue,
        e.dialogue,
        env.voice.client.instanceKey,
        voiceSha,
        "voice-v1",
      ),
      status: "pending",
      requestedBy: scope.userId,
      expiresAt: now + APPROVAL_TTL_MS,
    },
    {
      ...base,
      kind: "approval",
      id: a.video,
      binding: binding(
        TOOL_ID,
        ACTION_ID,
        t.video,
        e.video,
        env.video.client.instanceKey,
        videoSha,
        "video-v1",
      ),
      status: "pending",
      requestedBy: scope.userId,
      expiresAt: now + APPROVAL_TTL_MS,
    },
  ];
  const payload = JSON.stringify({
    userId: scope.userId,
    argumentsSha256: { voice: voiceSha, video: videoSha, compose: composeSha },
    requests: { [VOICE_TOOL_ID]: dialogue, [TOOL_ID]: render },
    compose,
  });
  // Both provider workflows read their request from their own root; write the same file to each.
  const roots = [...new Set([resolve(env.voice.requestRoot), resolve(env.video.requestRoot)])];
  for (const root of roots) {
    const file = requestFile(root, scope, projectId);
    await mkdir(join(root, scope.tenantId), { recursive: true, mode: 0o700 });
    await writeFile(file, payload, { mode: 0o600, flag: "wx" });
  }
  await store.commit(
    command(scope, projectId, `${projectId}.create`, records),
    records.map((record) => ({ record, expectedVersion: null })),
  );
  const activated = records
    .filter((r) => r.kind === "project" || r.kind === "task")
    .map((record) => ({
      record: {
        ...record,
        version: 2,
        updatedAt: now,
        status: record.kind === "project" ? "active" : "running",
      } as DurableRecord,
      expectedVersion: 1,
    }));
  await store.commit(command(scope, projectId, `${projectId}.activate`, activated), activated);
  return {
    projectId,
    tasks: t,
    approvals: { voice: { id: a.voice, version: 1 }, video: { id: a.video, version: 1 } },
    argumentsSha256: { voice: voiceSha, video: videoSha, compose: composeSha },
    summary: {
      title: dialogue.title,
      lineCount: dialogue.lines.length,
      speakers: [...new Set(dialogue.lines.map((l) => l.speaker))],
      aspect: render.aspect,
      subtitles: compose.subtitles,
      backgroundAudioFile: compose.backgroundAudioFile ?? null,
    },
  };
}

export interface NarratedSyncResult {
  projectId: string;
  jobs: (SyncResult["jobs"][number] | DialogueSyncResult["jobs"][number])[];
  compose: ComposeOutcome | { outcome: "error"; detail: string };
  projectStatus: string;
}

/** Advance both provider legs (never resubmitting) and then the local compose step. */
export async function syncNarratedProject(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: NarratedWorkflowEnv,
  projectId: string,
): Promise<NarratedSyncResult> {
  if (!ID.test(projectId) || !projectId.startsWith(NARRATED_PREFIX))
    throw new NarratedWorkflowError("INVALID_REQUEST");
  const records = await store.load(scope, projectId);
  if (!records) throw new NarratedWorkflowError("NOT_FOUND", 404);
  const voiceSync = await syncDialogueProject(store, scope, env.voice, projectId);
  const videoSync = await syncVideoProject(store, scope, env.video, projectId);
  const jobs = [...voiceSync.jobs, ...videoSync.jobs];
  let compose: NarratedSyncResult["compose"];
  try {
    const current = (await store.load(scope, projectId)) ?? records;
    const composeExecution = current.find(
      (r) => r.kind === "execution" && r.id === `${projectId}.t3.e1`,
    );
    if (composeExecution?.kind !== "execution")
      throw new NarratedWorkflowError("COMPOSE_EXECUTION_MISSING", 409);
    const spec = await loadCompose(env, scope, projectId, composeExecution.requestSha256);
    compose = await composeNarratedProject(
      store,
      scope,
      command(scope, projectId, `${projectId}.compose`, projectId),
      projectId,
      spec,
      env.compose,
    );
  } catch (error) {
    compose = {
      outcome: "error",
      detail:
        error instanceof ProviderContractError || error instanceof NarratedWorkflowError
          ? error.message
          : "COMPOSE_SYNC_FAILED",
    };
  }
  // Project completion is derived strictly from verified evidence on every required task.
  const after = (await store.load(scope, projectId)) ?? [];
  const project = after.find((r) => r.kind === "project");
  if (project?.kind === "project" && project.status === "active") {
    const allDone = project.requiredTaskIds.every(
      (id) => after.find((r) => r.id === id)?.status === "completed",
    );
    if (allDone) {
      const now = Date.now();
      await store.commit(command(scope, projectId, `${projectId}.complete`, project.version), [
        {
          record: { ...project, version: project.version + 1, updatedAt: now, status: "completed" },
          expectedVersion: project.version,
        },
      ]);
    }
  }
  const final = (await store.load(scope, projectId)) ?? [];
  return {
    projectId,
    jobs,
    compose,
    projectStatus: String(final.find((r) => r.kind === "project")?.status ?? "unknown"),
  };
}
