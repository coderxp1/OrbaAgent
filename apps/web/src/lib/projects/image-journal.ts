import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { containedArtifactPath } from "@/lib/artifact-path";
import { uploadBaseDir } from "@/lib/media";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { filesystemStorageKey } from "@orbaagent/shared/durable-contracts";
import type {
  Artifact,
  DurableRecord,
  Execution,
  PrincipalScope,
  Project,
  Task,
} from "@orbaagent/shared/durable-contracts";
interface ImageResult {
  name: string;
  success: boolean;
  toolCallId: string;
  output: string;
  metadata?: Record<string, unknown>;
}
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
/** Media tools whose verified outputs are retained as project artifacts. */
export const MEDIA_TOOL_NAMES: ReadonlySet<string> = new Set([
  "media_image_generate",
  "media_video_generate",
]);
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** Media type derived from the delivered file name plus a magic-byte check. */
function classifyMediaBytes(
  fileName: string,
  bytes: Buffer,
): { mediaType: string; valid: boolean } {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".mp4"))
    return {
      mediaType: "video/mp4",
      valid: bytes.length >= 12 && bytes.subarray(4, 8).toString("latin1") === "ftyp",
    };
  return {
    mediaType: "image/png",
    valid: bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_MAGIC),
  };
}
export const artifactStorageKey = (workspace: string, bundle: string, parts: readonly string[]) =>
  filesystemStorageKey(workspace, bundle, parts);
export function openImageJournal(scope: PrincipalScope): SqliteProjectStore | undefined {
  if (process.env.ORBA_PROJECT_PERSISTENCE_ENABLED !== "true") return undefined;
  const file = process.env.ORBA_PROJECT_DB_FILE;
  if (!file) throw new Error("Project database not configured");
  return SqliteProjectStore.openExisting(file, {
    scope,
    authorize: (request) => request.operation === "read" || request.operation === "mutate",
  });
}
/** Persist the capture/verification of an already generated image. This does NOT
 * pretend to be the GPU job lifecycle. No provider submission or approval grant. */
export async function persistVerifiedImageOutcome(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  result: ImageResult,
) {
  if (!MEDIA_TOOL_NAMES.has(result.name) || !result.success)
    throw new Error("Successful media result required");
  const output = JSON.parse(result.output);
  const metadata = result.metadata as Record<string, unknown> | undefined;
  const verification = metadata?.verification as Record<string, unknown> | undefined;
  if (
    verification?.verified !== true ||
    typeof verification.sha256 !== "string" ||
    !output.artifactUrl?.startsWith("/api/artifacts/")
  )
    throw new Error("Verified image reference required");
  return persistGeneratedArtifact(store, scope, {
    artifactUrl: output.artifactUrl,
    sha256: verification.sha256,
    toolCallId: result.toolCallId,
    title:
      result.name === "media_video_generate"
        ? "Retain verified generated video"
        : "Retain verified generated image",
  });
}

/** Server-produced content is captured and verified against its original digest. */
export async function persistGeneratedArtifact(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  generated: {
    artifactUrl: string;
    sha256: string;
    toolCallId: string;
    title: string;
    mediaType?: string;
  },
) {
  if (!generated.artifactUrl.startsWith("/api/artifacts/")) throw new Error("Invalid artifact URL");
  const parts = generated.artifactUrl
    .slice("/api/artifacts/".length)
    .split("/")
    .map(decodeURIComponent);
  const [tenant, bundle, ...pathParts] = parts;
  if (tenant !== scope.tenantId || !bundle || !pathParts.length)
    throw new Error("Artifact scope mismatch");
  const path = await containedArtifactPath(uploadBaseDir(), tenant, [bundle, ...pathParts]);
  const storageKey = artifactStorageKey(tenant, bundle, pathParts);
  const existing = await store.findVerifiedArtifact(scope, storageKey);
  if (existing?.kind === "artifact") {
    const current = await readFile(path);
    if (sha(current) !== existing.sha256) throw new Error("Stored artifact bytes changed");
    return {
      projectId: existing.projectId,
      taskId: existing.taskId,
      artifactRecordId: existing.id,
      artifactCaptureExecutionId: existing.producerExecutionId,
    };
  }
  const id = () => randomUUID();
  const projectId = id();
  const taskId = id();
  const captureId = id();
  const verifyId = id();
  const artifactId = id();
  const t = Date.now();
  const base = { ...scope, schemaVersion: 1 as const, version: 1, createdAt: t, updatedAt: t };
  const project: Project = {
    ...base,
    kind: "project",
    id: projectId,
    title: generated.title,
    status: "draft",
    taskIds: [taskId],
    requiredTaskIds: [taskId],
  };
  const task: Task = {
    ...base,
    kind: "task",
    id: taskId,
    projectId,
    status: "pending",
    specVersion: 1,
    criteria: [
      {
        id: "image",
        description: "Capture and verify delivered artifact bytes",
        required: true,
        kind: "artifact",
      },
    ],
    evidence: [],
  };
  const capture: Execution = {
    ...base,
    kind: "execution",
    id: captureId,
    projectId,
    taskId,
    taskSpecVersion: 1,
    operation: "execute",
    status: "queued",
    idempotencyKey: generated.toolCallId,
    requestSha256: sha(
      JSON.stringify({ toolCallId: generated.toolCallId, artifactUrl: generated.artifactUrl }),
    ),
    attempt: 1,
    verifiedArtifactIds: [],
  };
  const commit = async (
    key: string,
    mutations: { record: DurableRecord; expectedVersion: number | null }[],
  ) =>
    store.commit(
      { ...scope, projectId, idempotencyKey: key, requestSha256: sha(JSON.stringify(mutations)) },
      mutations,
    );
  await commit(
    "create",
    [project, task, capture].map((record) => ({ record, expectedVersion: null })),
  );
  let now = Date.now();
  const active: Project = { ...project, version: 2, status: "active", updatedAt: now };
  const running: Task = { ...task, version: 2, status: "running", updatedAt: now };
  const started: Execution = {
    ...capture,
    version: 2,
    status: "running",
    startedAt: now,
    updatedAt: now,
  };
  await commit("start", [
    { record: active, expectedVersion: 1 },
    { record: running, expectedVersion: 1 },
    { record: started, expectedVersion: 1 },
  ]);
  const bytes = await readFile(path);
  const digest = sha(bytes);
  const media = generated.mediaType
    ? { mediaType: generated.mediaType, valid: bytes.length > 0 }
    : classifyMediaBytes(pathParts[pathParts.length - 1] ?? "", bytes);
  now = Date.now();
  const captured: Execution = {
    ...started,
    version: 3,
    status: "succeeded",
    endedAt: now,
    updatedAt: now,
    resultSha256: digest,
  };
  const artifact: Artifact = {
    ...base,
    createdAt: now,
    updatedAt: now,
    kind: "artifact",
    id: artifactId,
    projectId,
    taskId,
    producerExecutionId: captureId,
    sha256: digest,
    bytes: bytes.length,
    mediaType: media.mediaType,
    storageKey,
    locator: { workspace: tenant, bundle, relativePath: pathParts.join("/") },
    access: "owner",
    status: "quarantined",
  };
  const verifier: Execution = {
    ...base,
    createdAt: now,
    updatedAt: now,
    kind: "execution",
    id: verifyId,
    projectId,
    taskId,
    taskSpecVersion: 1,
    operation: "verify",
    criterionId: "image",
    status: "queued",
    idempotencyKey: "verify-image",
    requestSha256: sha(JSON.stringify({ digest, expected: generated.sha256 })),
    attempt: 1,
    verifiedArtifactIds: [],
  };
  await commit("capture", [
    { record: captured, expectedVersion: 2 },
    { record: artifact, expectedVersion: null },
    { record: verifier, expectedVersion: null },
  ]);
  now = Date.now();
  const checking: Execution = {
    ...verifier,
    version: 2,
    status: "running",
    startedAt: now,
    updatedAt: now,
  };
  await commit("verify-start", [{ record: checking, expectedVersion: 1 }]);
  const valid = media.valid && digest === generated.sha256;
  now = Date.now();
  if (!valid) {
    await commit("verification-failed", [
      {
        record: {
          ...checking,
          version: 3,
          status: "failed",
          endedAt: now,
          updatedAt: now,
          errorCode: "ARTIFACT_MISMATCH",
        },
        expectedVersion: 2,
      },
      { record: { ...running, version: 3, status: "failed", updatedAt: now }, expectedVersion: 2 },
      { record: { ...active, version: 3, status: "blocked", updatedAt: now }, expectedVersion: 2 },
    ]);
    throw new Error("Durable image verification failed");
  }
  await commit("complete", [
    {
      record: {
        ...checking,
        version: 3,
        status: "succeeded",
        endedAt: now,
        updatedAt: now,
        resultSha256: digest,
        subjectSha256: digest,
        verifiedArtifactIds: [artifactId],
      },
      expectedVersion: 2,
    },
    {
      record: {
        ...artifact,
        version: 2,
        status: "verified",
        updatedAt: now,
        verificationExecutionId: verifyId,
      },
      expectedVersion: 1,
    },
    {
      record: {
        ...running,
        version: 3,
        status: "completed",
        updatedAt: now,
        evidence: [
          {
            criterionId: "image",
            verificationExecutionId: verifyId,
            artifactId,
            artifactSha256: digest,
          },
        ],
      },
      expectedVersion: 2,
    },
    { record: { ...active, version: 3, status: "completed", updatedAt: now }, expectedVersion: 2 },
  ]);
  return { projectId, taskId, artifactRecordId: artifactId, artifactCaptureExecutionId: captureId };
}
