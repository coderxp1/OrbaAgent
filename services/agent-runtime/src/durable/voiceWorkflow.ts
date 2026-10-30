/**
 * Orba Voice dialogue workflow: a user-facing, approval-gated path from "two speakers, N lines"
 * to a verified `dialogue.wav` artifact. Structure mirrors videoWorkflow.ts so the web layer can
 * dispatch approvals and syncs by `binding.tool` without learning provider internals.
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
import { ProviderContractError, type RightsManifest } from "./moneyPrinterProvider.js";
import {
  type DialogueRequest,
  type OrbaVoiceClient,
  VOICE_ACTION_ID,
  VOICE_TOOL_ID,
  dialogueRequestSha256,
  finalizeDialogueDispatch,
  submitDialogueDispatch,
  validateDialogueRequest,
} from "./orbaVoiceProvider.js";
import type { DispatchIntent, SqliteProjectStore } from "./sqliteStore.js";

export {
  OrbaVoiceClient,
  VOICE_ACTION_ID,
  VOICE_TOOL_ID,
  validateDialogueRequest,
} from "./orbaVoiceProvider.js";
export type { DialogueRequest } from "./orbaVoiceProvider.js";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export class VoiceWorkflowError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: 400 | 404 | 409 | 503 = 400,
  ) {
    super(code);
  }
}

export interface VoiceWorkflowEnv {
  client: OrbaVoiceClient;
  manifest: RightsManifest;
  /** Tenant-partitioned upload root served by /api/artifacts (verified artifacts only). */
  uploadRoot: string;
  /** Where the validated dialogue request is kept until dispatch (tenant-partitioned, 0600). */
  requestRoot: string;
  workerId: string;
  now?: () => number;
  pollMs?: number;
  maxWaitMs?: number;
}

export interface DialogueRequestResult {
  projectId: string;
  taskId: string;
  executionId: string;
  approvalId: string;
  approvalVersion: number;
  argumentsSha256: string;
  dialogue: { title: string; lineCount: number; speakers: string[]; pauseMs: number };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the user's form input into a dialogue request. Only manifest voices are accepted. */
export function dialogueRequestFromInput(
  input: unknown,
  manifest: RightsManifest,
): DialogueRequest {
  try {
    return validateDialogueRequest(input, manifest);
  } catch (error) {
    if (error instanceof ProviderContractError) throw new VoiceWorkflowError(error.message);
    throw error;
  }
}

function requestFile(env: VoiceWorkflowEnv, scope: PrincipalScope, projectId: string): string {
  if (!isAbsolute(env.requestRoot)) throw new VoiceWorkflowError("REQUEST_ROOT_INVALID", 503);
  if (!ID.test(projectId) || !ID.test(scope.tenantId))
    throw new VoiceWorkflowError("INVALID_REQUEST");
  const file = resolve(env.requestRoot, scope.tenantId, `${projectId}.json`);
  if (!file.startsWith(resolve(env.requestRoot) + sep)) throw new VoiceWorkflowError("PATH_ESCAPE");
  return file;
}

async function loadRequest(
  env: VoiceWorkflowEnv,
  scope: PrincipalScope,
  intent: DispatchIntent,
): Promise<DialogueRequest> {
  const text = await readFile(requestFile(env, scope, intent.projectId), "utf8").catch(() => null);
  if (text === null) throw new VoiceWorkflowError("REQUEST_MISSING", 409);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new VoiceWorkflowError("REQUEST_CORRUPT", 409);
  }
  const request = isObject(parsed)
    ? (parsed.request ?? (isObject(parsed.requests) ? parsed.requests[VOICE_TOOL_ID] : undefined))
    : undefined;
  if (
    !isObject(parsed) ||
    typeof parsed.userId !== "string" ||
    parsed.userId !== scope.userId ||
    !isObject(request)
  )
    throw new VoiceWorkflowError("REQUEST_SCOPE_MISMATCH", 404);
  const validated = dialogueRequestFromInput(request, env.manifest);
  if (dialogueRequestSha256(validated) !== intent.binding.argumentsSha256)
    throw new VoiceWorkflowError("REQUEST_BINDING_MISMATCH", 409);
  return validated;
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

/** Create the durable request. Nothing is sent to the provider here. */
export async function createDialogueRequest(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: VoiceWorkflowEnv,
  input: unknown,
): Promise<DialogueRequestResult> {
  const dialogue = dialogueRequestFromInput(input, env.manifest);
  const argumentsSha256 = dialogueRequestSha256(dialogue);
  const now = env.now?.() ?? Date.now();
  const projectId = `dialogue-${randomUUID()}`;
  const taskId = `${projectId}.t1`;
  const executionId = `${projectId}.e1`;
  const approvalId = `${projectId}.a1`;
  const binding: ApprovalBinding = {
    tenantId: scope.tenantId,
    userId: scope.userId,
    projectId,
    taskId,
    executionId,
    tool: VOICE_TOOL_ID,
    action: VOICE_ACTION_ID,
    targetId: env.client.instanceKey,
    targetVersion: 1,
    argumentsSha256,
    policyVersion: "voice-v1",
  };
  const base = {
    tenantId: scope.tenantId,
    userId: scope.userId,
    schemaVersion: 1 as const,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const records: DurableRecord[] = [
    {
      ...base,
      kind: "project",
      id: projectId,
      title: `Dialogue: ${dialogue.title}`.slice(0, 200),
      status: "draft",
      taskIds: [taskId],
      requiredTaskIds: [taskId],
    },
    {
      ...base,
      kind: "task",
      id: taskId,
      projectId,
      specVersion: 1,
      status: "pending",
      criteria: [
        {
          id: "dialogue",
          description: "Verified WAV dialogue synthesised from rights-cleared preset voices",
          kind: "artifact",
          required: true,
        },
      ],
      evidence: [],
    },
    {
      ...base,
      kind: "execution",
      id: executionId,
      projectId,
      taskId,
      taskSpecVersion: 1,
      operation: "execute",
      status: "queued",
      idempotencyKey: `${projectId}.synthesize`,
      requestSha256: argumentsSha256,
      attempt: 1,
      verifiedArtifactIds: [],
    },
    {
      ...base,
      kind: "approval",
      id: approvalId,
      binding,
      status: "pending",
      requestedBy: scope.userId,
      expiresAt: now + APPROVAL_TTL_MS,
    },
  ];
  const file = requestFile(env, scope, projectId);
  await mkdir(join(env.requestRoot, scope.tenantId), { recursive: true, mode: 0o700 });
  await writeFile(
    file,
    JSON.stringify({ userId: scope.userId, argumentsSha256, request: dialogue }),
    { mode: 0o600, flag: "wx" },
  );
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
    taskId,
    executionId,
    approvalId,
    approvalVersion: 1,
    argumentsSha256,
    dialogue: {
      title: dialogue.title,
      lineCount: dialogue.lines.length,
      speakers: [...new Set(dialogue.lines.map((l) => l.speaker))],
      pauseMs: dialogue.pauseMs,
    },
  };
}

export type DialogueApprovalOutcome =
  | { decision: "rejected" }
  | {
      decision: "approved";
      intentId: string;
      dispatch: Awaited<ReturnType<typeof submitDialogueDispatch>>;
      finalize?: { verified: boolean; artifactId: string; sha256: string } | { error: string };
    };

/** Owner decides the approval. "approved" consumes it into a dispatch intent, performs the single
 * submission (sequential line synthesis, one acknowledgement) and, when that succeeded, assembles
 * and verifies the dialogue right away. A failure between the two steps is picked up by sync. */
export async function decideDialogueApproval(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: VoiceWorkflowEnv,
  projectId: string,
  approvalId: string,
  expectedVersion: number,
  decision: "approved" | "rejected",
): Promise<DialogueApprovalOutcome> {
  if (!ID.test(projectId) || !ID.test(approvalId) || !Number.isSafeInteger(expectedVersion))
    throw new VoiceWorkflowError("INVALID_REQUEST");
  const records = await store.load(scope, projectId);
  if (!records) throw new VoiceWorkflowError("NOT_FOUND", 404);
  const approval = records.find((r) => r.id === approvalId);
  if (approval?.kind !== "approval") throw new VoiceWorkflowError("NOT_FOUND", 404);
  if (
    approval.binding.tool !== VOICE_TOOL_ID ||
    approval.binding.targetId !== env.client.instanceKey
  )
    throw new VoiceWorkflowError("APPROVAL_NOT_FOR_THIS_PROVIDER", 409);
  const payload = { approvalId, expectedVersion, decision };
  await store.decideApproval(
    command(scope, projectId, `${approvalId}.decide.${decision}`, payload),
    approvalId,
    expectedVersion,
    decision,
  );
  if (decision === "rejected") return { decision };
  const consumed = await store.consumeApproval(
    command(scope, projectId, `${approvalId}.consume`, payload),
    approvalId,
    expectedVersion + 1,
    approval.binding,
  );
  const intent = await store.getDispatch(scope, consumed.dispatchIntentId);
  const dialogue = await loadRequest(env, scope, intent);
  const dispatch = await submitDialogueDispatch(store, scope, projectId, dialogue, {
    client: env.client,
    manifest: env.manifest,
    uploadRoot: env.uploadRoot,
    workerId: env.workerId,
    pollMs: env.pollMs,
    maxWaitMs: env.maxWaitMs,
  });
  const outcome: DialogueApprovalOutcome = {
    decision,
    intentId: consumed.dispatchIntentId,
    dispatch,
  };
  if (dispatch.outcome === "submitted") {
    try {
      const result = await finalizeDialogueDispatch(
        store,
        scope,
        command(scope, projectId, `${intent.id}.finalize`, intent.id),
        intent.id,
        env,
        { request: dialogue, completeTask: true },
      );
      outcome.finalize = {
        verified: result.verified,
        artifactId: result.artifactId,
        sha256: result.sha256,
      };
    } catch (error) {
      outcome.finalize = {
        error: error instanceof ProviderContractError ? error.message : "FINALIZE_FAILED",
      };
    }
  }
  return outcome;
}

export interface DialogueSyncResult {
  projectId: string;
  jobs: {
    intentId: string;
    status: DispatchIntent["status"];
    providerJobId: string | null;
    executionStatus?: string;
    action: "none" | "submitted" | "finalized" | "error";
    detail?: string;
  }[];
}

/** Advance every voice dispatch of an owned project without ever resubmitting:
 * - pending (approved, not yet submitted): one submission attempt (+ finalisation)
 * - submitted: finalise from the on-disk receipt (idempotent)
 * - unknown: left for operator review; the provider is never contacted again. */
export async function syncDialogueProject(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: VoiceWorkflowEnv,
  projectId: string,
): Promise<DialogueSyncResult> {
  if (!ID.test(projectId)) throw new VoiceWorkflowError("INVALID_REQUEST");
  const records = await store.load(scope, projectId);
  if (!records) throw new VoiceWorkflowError("NOT_FOUND", 404);
  const jobs: DialogueSyncResult["jobs"] = [];
  await store.recoverExpiredClaims(scope, projectId);
  for (const intent of await store.listDispatches(scope, projectId)) {
    if (intent.binding.tool !== VOICE_TOOL_ID) continue;
    const entry: DialogueSyncResult["jobs"][number] = {
      intentId: intent.id,
      status: intent.status,
      providerJobId: intent.providerJobId,
      action: "none",
    };
    jobs.push(entry);
    try {
      let current = intent;
      if (current.status === "pending") {
        const dialogue = await loadRequest(env, scope, current);
        const outcome = await submitDialogueDispatch(store, scope, projectId, dialogue, {
          client: env.client,
          manifest: env.manifest,
          uploadRoot: env.uploadRoot,
          workerId: env.workerId,
          pollMs: env.pollMs,
          maxWaitMs: env.maxWaitMs,
        });
        entry.action = "submitted";
        entry.detail = outcome.outcome;
        current = await store.getDispatch(scope, current.id);
        entry.status = current.status;
        entry.providerJobId = current.providerJobId;
      }
      if (current.status === "submitted") {
        const dialogue = await loadRequest(env, scope, current);
        const result = await finalizeDialogueDispatch(
          store,
          scope,
          command(scope, projectId, `${current.id}.finalize`, current.id),
          current.id,
          env,
          { request: dialogue, completeTask: true },
        );
        entry.action = "finalized";
        entry.executionStatus = result.executionStatus;
        entry.detail = result.verified ? "verified" : "quarantined";
        current = await store.getDispatch(scope, current.id);
        entry.status = current.status;
      }
    } catch (error) {
      entry.action = "error";
      entry.detail =
        error instanceof ProviderContractError || error instanceof VoiceWorkflowError
          ? error.message
          : "SYNC_FAILED";
    }
  }
  return { projectId, jobs };
}
