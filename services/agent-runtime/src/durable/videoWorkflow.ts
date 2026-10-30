/**
 * User-facing video workflow on top of the MoneyPrinterTurbo adapter.
 *
 * Request -> durable Project/Task/Execution + pending Approval -> explicit owner approval ->
 * exactly one provider submission -> owner-driven sync (poll, exact-identity recovery, bounded
 * ingest, verification). Everything runs in the authenticated owner's scope; the render inputs
 * (footage, voice, font, background audio) come ONLY from the server-side rights manifest, never
 * from the client body. No background worker exists yet: progress happens when the owner syncs.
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
  type MoneyPrinterClient,
  type MoneyPrinterRenderRequest,
  ProviderContractError,
  type RightsManifest,
  TOOL_ID,
  ingestMoneyPrinterArtifact,
  recoverMoneyPrinterDispatch,
  renderRequestSha256,
  submitMoneyPrinterDispatch,
  validateRenderRequest,
} from "./moneyPrinterProvider.js";
import { reconcileMoneyPrinterJob } from "./moneyPrinterReader.js";
import type { DispatchIntent, SqliteProjectStore } from "./sqliteStore.js";

export { MoneyPrinterClient, parseRightsManifest } from "./moneyPrinterProvider.js";
export type { MoneyPrinterRenderRequest, RightsManifest } from "./moneyPrinterProvider.js";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export class VideoWorkflowError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: 400 | 404 | 409 | 503 = 400,
  ) {
    super(code);
  }
}

export interface VideoWorkflowEnv {
  client: MoneyPrinterClient;
  manifest: RightsManifest;
  /** Directory with footage/ and narration/ as produced by infra/experiments/moneyprinterturbo/rights. */
  rightsRoot: string;
  /** Tenant-partitioned upload root served by /api/artifacts (verified artifacts only). */
  uploadRoot: string;
  /** Where the validated render request is kept until dispatch (tenant-partitioned, 0600). */
  requestRoot: string;
  workerId: string;
  now?: () => number;
}

/** What a user may actually choose. Everything else is policy from the manifest. */
export interface VideoRequestInput {
  subject: string;
  script: string;
  aspect?: "9:16" | "16:9" | "1:1";
  subtitles?: boolean;
}

export interface VideoRequestResult {
  projectId: string;
  taskId: string;
  executionId: string;
  approvalId: string;
  approvalVersion: number;
  argumentsSha256: string;
  render: {
    footage: string[];
    voiceName?: string;
    backgroundAudioFile?: string;
    fontFileName: string;
    aspect: string;
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build the render request from user text + manifest policy. Throws when the manifest cannot
 * supply a cleared voice, font or footage, so an uncleared render can never be created. */
export function renderRequestFromInput(
  input: unknown,
  manifest: RightsManifest,
  options: { backgroundAudio?: boolean } = {},
): MoneyPrinterRenderRequest {
  if (!isObject(input)) throw new VideoWorkflowError("INVALID_REQUEST");
  const { subject, script, aspect, subtitles } = input;
  if (typeof subject !== "string" || subject.trim().length < 3 || subject.length > 200)
    throw new VideoWorkflowError("INVALID_SUBJECT");
  if (/[[\]]/.test(subject)) throw new VideoWorkflowError("INVALID_SUBJECT");
  if (typeof script !== "string" || script.trim().length < 10 || script.length > 4000)
    throw new VideoWorkflowError("INVALID_SCRIPT");
  if (aspect !== undefined && !["9:16", "16:9", "1:1"].includes(String(aspect)))
    throw new VideoWorkflowError("INVALID_ASPECT");
  if (subtitles !== undefined && typeof subtitles !== "boolean")
    throw new VideoWorkflowError("INVALID_SUBTITLES");
  const footage = manifest.footage.slice(0, 3).map((f) => f.file);
  const font = manifest.fonts[0]?.fileName;
  const voice = manifest.narration.find((n) => n.voiceName)?.voiceName;
  const background =
    options.backgroundAudio === false
      ? undefined
      : manifest.narration.find((n) => n.audioFile)?.audioFile;
  if (footage.length === 0 || !font || !voice)
    throw new VideoWorkflowError("RIGHTS_MANIFEST_INCOMPLETE", 503);
  const candidate: MoneyPrinterRenderRequest = {
    subject: subject.trim(),
    script: script.trim(),
    footage,
    aspect: (aspect as MoneyPrinterRenderRequest["aspect"] | undefined) ?? "9:16",
    clipDurationSeconds: 4,
    concatMode: "sequential",
    // Subtitles need a subtitle provider that does not download models; default off.
    subtitles: subtitles === true,
    fontFileName: font,
    voiceName: voice,
    ...(background ? { backgroundAudioFile: background } : {}),
    threads: 2,
  };
  try {
    return validateRenderRequest(candidate, manifest);
  } catch (error) {
    if (error instanceof ProviderContractError) throw new VideoWorkflowError(error.message);
    throw error;
  }
}

function requestFile(env: VideoWorkflowEnv, scope: PrincipalScope, projectId: string): string {
  if (!isAbsolute(env.requestRoot)) throw new VideoWorkflowError("REQUEST_ROOT_INVALID", 503);
  if (!ID.test(projectId) || !ID.test(scope.tenantId))
    throw new VideoWorkflowError("INVALID_REQUEST");
  const file = resolve(env.requestRoot, scope.tenantId, `${projectId}.json`);
  if (!file.startsWith(resolve(env.requestRoot) + sep)) throw new VideoWorkflowError("PATH_ESCAPE");
  return file;
}

async function loadRequest(
  env: VideoWorkflowEnv,
  scope: PrincipalScope,
  intent: DispatchIntent,
): Promise<MoneyPrinterRenderRequest> {
  const text = await readFile(requestFile(env, scope, intent.projectId), "utf8").catch(() => null);
  if (text === null) throw new VideoWorkflowError("REQUEST_MISSING", 409);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new VideoWorkflowError("REQUEST_CORRUPT", 409);
  }
  // Single-provider projects store `request`; combined (narrated) projects store one request per
  // tool under `requests`. Either way the owner check and the binding digest check apply.
  const request = isObject(parsed)
    ? (parsed.request ?? (isObject(parsed.requests) ? parsed.requests[TOOL_ID] : undefined))
    : undefined;
  if (
    !isObject(parsed) ||
    typeof parsed.userId !== "string" ||
    parsed.userId !== scope.userId ||
    !isObject(request)
  )
    throw new VideoWorkflowError("REQUEST_SCOPE_MISMATCH", 404);
  const validated = validateRenderRequest(request, env.manifest);
  if (renderRequestSha256(validated) !== intent.binding.argumentsSha256)
    throw new VideoWorkflowError("REQUEST_BINDING_MISMATCH", 409);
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
export async function createVideoRequest(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: VideoWorkflowEnv,
  input: unknown,
): Promise<VideoRequestResult> {
  const render = renderRequestFromInput(input, env.manifest);
  const argumentsSha256 = renderRequestSha256(render);
  const now = env.now?.() ?? Date.now();
  const projectId = `video-${randomUUID()}`;
  const taskId = `${projectId}.t1`;
  const executionId = `${projectId}.e1`;
  const approvalId = `${projectId}.a1`;
  const binding: ApprovalBinding = {
    tenantId: scope.tenantId,
    userId: scope.userId,
    projectId,
    taskId,
    executionId,
    tool: TOOL_ID,
    action: ACTION_ID,
    targetId: env.client.instanceKey,
    targetVersion: 1,
    argumentsSha256,
    policyVersion: "video-v1",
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
      title: `Video: ${render.subject}`.slice(0, 200),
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
          id: "video",
          description: "Verified MP4 rendered from rights-cleared inputs",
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
      idempotencyKey: `${projectId}.render`,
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
  // Persist the request before the durable records so a committed approval always has its
  // arguments on disk. 0600 and tenant-partitioned; the artifact route cannot serve it.
  const file = requestFile(env, scope, projectId);
  await mkdir(join(env.requestRoot, scope.tenantId), { recursive: true, mode: 0o700 });
  await writeFile(
    file,
    JSON.stringify({ userId: scope.userId, argumentsSha256, request: render }),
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
    render: {
      footage: render.footage,
      voiceName: render.voiceName,
      backgroundAudioFile: render.backgroundAudioFile,
      fontFileName: render.fontFileName,
      aspect: render.aspect,
    },
  };
}

export type ApprovalOutcome =
  | { decision: "rejected" }
  | {
      decision: "approved";
      intentId: string;
      dispatch: Awaited<ReturnType<typeof submitMoneyPrinterDispatch>>;
    };

/** Owner decides the approval. "approved" consumes it into a dispatch intent and performs the
 * single submission immediately (one POST; 4xx -> cancelled, uncertainty -> unknown). */
export async function decideVideoApproval(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: VideoWorkflowEnv,
  projectId: string,
  approvalId: string,
  expectedVersion: number,
  decision: "approved" | "rejected",
): Promise<ApprovalOutcome> {
  if (!ID.test(projectId) || !ID.test(approvalId) || !Number.isSafeInteger(expectedVersion))
    throw new VideoWorkflowError("INVALID_REQUEST");
  const records = await store.load(scope, projectId);
  if (!records) throw new VideoWorkflowError("NOT_FOUND", 404);
  const approval = records.find((r) => r.id === approvalId);
  if (approval?.kind !== "approval") throw new VideoWorkflowError("NOT_FOUND", 404);
  if (approval.binding.tool !== TOOL_ID || approval.binding.targetId !== env.client.instanceKey)
    throw new VideoWorkflowError("APPROVAL_NOT_FOR_THIS_PROVIDER", 409);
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
  const render = await loadRequest(env, scope, intent);
  const dispatch = await submitMoneyPrinterDispatch(store, scope, projectId, render, {
    client: env.client,
    manifest: env.manifest,
    rightsRoot: env.rightsRoot,
    workerId: env.workerId,
  });
  return { decision, intentId: consumed.dispatchIntentId, dispatch };
}

export interface SyncResult {
  projectId: string;
  jobs: {
    intentId: string;
    status: DispatchIntent["status"];
    providerJobId: string | null;
    executionStatus?: string;
    action: "none" | "submitted" | "reconciled" | "recovered" | "ingested" | "error";
    detail?: string;
  }[];
}

/** Advance every dispatch of an owned project without ever resubmitting:
 * - pending (approved, not yet submitted): one submission attempt
 * - submitted: reconcile; on success with artifacts: bounded ingest + verification
 * - unknown: exact-identity recovery only (never a new POST). */
export async function syncVideoProject(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  env: VideoWorkflowEnv,
  projectId: string,
): Promise<SyncResult> {
  if (!ID.test(projectId)) throw new VideoWorkflowError("INVALID_REQUEST");
  const records = await store.load(scope, projectId);
  if (!records) throw new VideoWorkflowError("NOT_FOUND", 404);
  const jobs: SyncResult["jobs"] = [];
  // Expired claims become `unknown` (never requeued); live claims are left to their holder.
  await store.recoverExpiredClaims(scope, projectId);
  for (const intent of await store.listDispatches(scope, projectId)) {
    if (intent.binding.tool !== TOOL_ID) continue;
    const entry: SyncResult["jobs"][number] = {
      intentId: intent.id,
      status: intent.status,
      providerJobId: intent.providerJobId,
      action: "none",
    };
    jobs.push(entry);
    try {
      let current = intent;
      if (current.status === "pending") {
        const render = await loadRequest(env, scope, current);
        const outcome = await submitMoneyPrinterDispatch(store, scope, projectId, render, {
          client: env.client,
          manifest: env.manifest,
          rightsRoot: env.rightsRoot,
          workerId: env.workerId,
        });
        entry.action = "submitted";
        entry.detail = outcome.outcome;
        current = await store.getDispatch(scope, current.id);
        entry.status = current.status;
        entry.providerJobId = current.providerJobId;
      }
      if (current.status === "unknown") {
        const render = await loadRequest(env, scope, current);
        const recovered = await recoverMoneyPrinterDispatch(
          store,
          scope,
          current.id,
          render,
          env.client,
        );
        entry.action = recovered.recovered ? "recovered" : entry.action;
        current = await store.getDispatch(scope, current.id);
        entry.status = current.status;
        entry.providerJobId = current.providerJobId;
      }
      if (current.status === "submitted") {
        const receipt = await reconcileMoneyPrinterJob(
          store,
          scope,
          command(scope, projectId, `${current.id}.observe.${randomUUID()}`, current.id),
          current.id,
          env.client.reader,
        );
        entry.executionStatus = receipt.executionStatus;
        if (entry.action === "none") entry.action = "reconciled";
        if (receipt.executionStatus === "succeeded" && receipt.artifactPaths.length > 0) {
          const ingest = await ingestMoneyPrinterArtifact(
            store,
            scope,
            command(scope, projectId, `${current.id}.ingest`, current.id),
            current.id,
            env.client,
            {
              uploadRoot: env.uploadRoot,
              artifactPaths: receipt.artifactPaths,
              completeTask: true,
            },
          );
          entry.action = "ingested";
          entry.detail = ingest.verified ? "verified" : "quarantined";
        }
        current = await store.getDispatch(scope, current.id);
        entry.status = current.status;
      }
    } catch (error) {
      entry.action = "error";
      entry.detail =
        error instanceof ProviderContractError || error instanceof VideoWorkflowError
          ? error.message
          : "SYNC_FAILED";
    }
  }
  return { projectId, jobs };
}
