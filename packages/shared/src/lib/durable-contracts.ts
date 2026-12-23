import { createHash } from "node:crypto";
/** Persistence contracts only. No database adapter, migration or approval authority. */
import { z } from "zod";
const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Integer = z.number().int().nonnegative().safe();
export const ScopeSchema = z.object({ tenantId: Id, userId: Id }).strict();
export type PrincipalScope = z.infer<typeof ScopeSchema>;
const base = {
  schemaVersion: z.literal(1),
  id: Id,
  tenantId: Id,
  userId: Id,
  version: Integer.positive(),
  createdAt: Integer,
  updatedAt: Integer,
};
const uniqueIds = z
  .array(Id)
  .max(10000)
  .refine((v) => new Set(v).size === v.length, "Duplicate IDs");
export const ProjectSchema = z
  .object({
    ...base,
    kind: z.literal("project"),
    title: z.string().trim().min(1).max(500),
    status: z.enum(["draft", "active", "blocked", "completed", "cancelled"]),
    taskIds: uniqueIds,
    requiredTaskIds: uniqueIds,
  })
  .strict();
export const TaskSchema = z
  .object({
    ...base,
    kind: z.literal("task"),
    projectId: Id,
    specVersion: Integer.positive(),
    status: z.enum(["pending", "running", "blocked", "completed", "failed", "cancelled"]),
    criteria: z
      .array(
        z
          .object({
            id: Id,
            description: z.string().trim().min(1).max(2000),
            required: z.boolean(),
            kind: z.enum(["artifact", "check"]),
          })
          .strict(),
      )
      .min(1)
      .max(1000),
    evidence: z
      .array(
        z
          .object({
            criterionId: Id,
            verificationExecutionId: Id,
            artifactId: Id.optional(),
            artifactSha256: Digest.optional(),
          })
          .strict(),
      )
      .max(1000),
  })
  .strict();
export const ExecutionSchema = z
  .object({
    ...base,
    kind: z.literal("execution"),
    projectId: Id,
    taskId: Id,
    taskSpecVersion: Integer.positive(),
    operation: z.enum(["execute", "verify"]),
    criterionId: Id.optional(),
    status: z.enum([
      "queued",
      "running",
      "cancel_requested",
      "succeeded",
      "failed",
      "cancelled",
      "unknown",
    ]),
    idempotencyKey: Id,
    requestSha256: Digest,
    attempt: Integer.positive(),
    providerJobId: Id.optional(),
    startedAt: Integer.optional(),
    endedAt: Integer.optional(),
    resultSha256: Digest.optional(),
    subjectSha256: Digest.optional(),
    verifiedArtifactIds: uniqueIds,
    errorCode: Id.optional(),
  })
  .strict();
export const ArtifactLocatorSchema = z
  .object({
    workspace: Id,
    bundle: Id,
    relativePath: z
      .string()
      .min(1)
      .max(1024)
      .refine(
        (value) =>
          !value.startsWith("/") &&
          !/[\\%\0]/.test(value) &&
          value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
        "Unsafe artifact locator",
      ),
  })
  .strict();
export function filesystemStorageKey(
  workspace: string,
  bundle: string,
  parts: readonly string[],
): string {
  return createHash("sha256")
    .update(JSON.stringify([workspace, bundle, parts.join("/")]))
    .digest("hex");
}
export const ArtifactSchema = z
  .object({
    ...base,
    kind: z.literal("artifact"),
    projectId: Id,
    taskId: Id,
    producerExecutionId: Id,
    sha256: Digest,
    bytes: Integer.positive(),
    mediaType: z.string().regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/),
    // Opaque storage key, never a client path, bearer URL or provider secret.
    storageKey: Id,
    locator: ArtifactLocatorSchema.optional(),
    access: z.literal("owner"),
    status: z.enum(["quarantined", "verified", "rejected"]),
    verificationExecutionId: Id.optional(),
  })
  .strict();
export const ApprovalBindingSchema = z
  .object({
    ...ScopeSchema.shape,
    projectId: Id,
    taskId: Id,
    executionId: Id,
    tool: Id,
    action: Id,
    targetId: Id,
    targetVersion: Integer.positive(),
    argumentsSha256: Digest,
    policyVersion: Id,
  })
  .strict();
export type ApprovalBinding = z.infer<typeof ApprovalBindingSchema>;
export const ApprovalSchema = z
  .object({
    ...base,
    kind: z.literal("approval"),
    binding: ApprovalBindingSchema,
    status: z.enum(["pending", "approved", "rejected", "revoked", "consumed"]),
    requestedBy: Id,
    decidedBy: Id.optional(),
    decidedAt: Integer.optional(),
    expiresAt: Integer,
    consumedByExecutionId: Id.optional(),
    consumedAt: Integer.optional(),
  })
  .strict();
export const DurableRecordSchema = z
  .discriminatedUnion("kind", [
    ProjectSchema,
    TaskSchema,
    ExecutionSchema,
    ArtifactSchema,
    ApprovalSchema,
  ])
  .superRefine((v, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if (v.updatedAt < v.createdAt) fail("Non-monotonic timestamps");
    if (v.kind === "project" && v.requiredTaskIds.some((id) => !v.taskIds.includes(id)))
      fail("Required task absent from project");
    if (v.kind === "task") {
      if (new Set(v.criteria.map((c) => c.id)).size !== v.criteria.length)
        fail("Duplicate criteria");
      if (new Set(v.evidence.map((e) => e.criterionId)).size !== v.evidence.length)
        fail("Duplicate evidence");
      if (v.evidence.some((e) => !v.criteria.some((c) => c.id === e.criterionId)))
        fail("Unknown criterion");
    }
    if (v.kind === "execution") {
      if ((v.operation === "verify") !== (v.criterionId !== undefined))
        fail("Verifier criterion binding required");
      const terminal = ["succeeded", "failed", "cancelled"].includes(v.status);
      if (terminal !== (v.endedAt !== undefined)) fail("Terminal timestamp mismatch");
      if (v.startedAt !== undefined && (v.startedAt < v.createdAt || v.startedAt > v.updatedAt))
        fail("Execution starts before creation");
      if (
        v.endedAt !== undefined &&
        ((v.startedAt === undefined && v.status !== "cancelled") ||
          v.endedAt < (v.startedAt ?? v.createdAt) ||
          v.endedAt > v.updatedAt)
      )
        fail("Invalid execution end");
      if (v.status === "succeeded" && (!v.resultSha256 || v.errorCode))
        fail("Success requires result digest and no error");
      if (v.status === "failed" && !v.errorCode) fail("Failure requires error code");
      if (v.operation !== "verify" && v.verifiedArtifactIds.length)
        fail("Only verifier may attest artifacts");
    }
    if (
      v.kind === "artifact" &&
      (v.status === "verified") !== (v.verificationExecutionId !== undefined)
    )
      fail("Verification reference mismatch");
    if (v.kind === "approval") {
      if (
        v.tenantId !== v.binding.tenantId ||
        v.userId !== v.binding.userId ||
        v.requestedBy !== v.userId
      )
        fail("Approval scope mismatch");
      if (v.expiresAt <= v.createdAt) fail("Invalid expiry");
      if (v.status !== "pending" && (!v.decidedBy || v.decidedAt === undefined))
        fail("Decision identity required");
      if (v.status === "pending" && (v.decidedBy || v.decidedAt !== undefined))
        fail("Pending approval has decision");
      if (
        v.decidedAt !== undefined &&
        (v.decidedAt < v.createdAt || v.decidedAt >= v.expiresAt || v.decidedAt > v.updatedAt)
      )
        fail("Invalid decision time");
      if (v.status === "consumed") {
        if (
          v.consumedByExecutionId !== v.binding.executionId ||
          v.consumedAt === undefined ||
          v.consumedAt < (v.decidedAt ?? Number.POSITIVE_INFINITY) ||
          v.consumedAt >= v.expiresAt ||
          v.consumedAt > v.updatedAt
        )
          fail("Invalid consumption");
      } else if (v.consumedAt !== undefined || v.consumedByExecutionId !== undefined)
        fail("Unexpected consumption");
    }
  });
export type DurableRecord = z.infer<typeof DurableRecordSchema>;
export type Project = z.infer<typeof ProjectSchema>;
export type Task = z.infer<typeof TaskSchema>;
export type Execution = z.infer<typeof ExecutionSchema>;
export type Artifact = z.infer<typeof ArtifactSchema>;
export type Approval = z.infer<typeof ApprovalSchema>;
export class ContractViolation extends Error {}
const requireContract = (ok: boolean, message: string): void => {
  if (!ok) throw new ContractViolation(message);
};
export function assertScope(scope: PrincipalScope, record: PrincipalScope): void {
  ScopeSchema.parse(scope);
  requireContract(
    scope.tenantId === record.tenantId && scope.userId === record.userId,
    "NOT_FOUND",
  );
}
/** Must receive a complete, transactionally consistent, repository-loaded graph, never client proof. */
export function validateProjectGraph(
  scope: PrincipalScope,
  input: readonly unknown[],
): DurableRecord[] {
  const records = input.map((v) => DurableRecordSchema.parse(v));
  const projects = records.filter((v): v is Project => v.kind === "project");
  requireContract(projects.length === 1, "ONE_PROJECT_REQUIRED");
  const project = projects[0];
  const byId = new Map(records.map((v) => [v.id, v]));
  requireContract(byId.size === records.length, "DUPLICATE_RECORD");
  for (const v of records) {
    assertScope(scope, v);
    if (v.kind === "project") continue;
    const projectId = v.kind === "approval" ? v.binding.projectId : v.projectId;
    requireContract(projectId === project.id, "PROJECT_MISMATCH");
    if (v.kind === "task") {
      requireContract(project.taskIds.includes(v.id), "UNLISTED_TASK");
      for (const evidence of v.evidence) {
        const verifier = byId.get(evidence.verificationExecutionId);
        requireContract(
          verifier?.kind === "execution" &&
            verifier.taskId === v.id &&
            verifier.taskSpecVersion === v.specVersion &&
            verifier.operation === "verify" &&
            verifier.criterionId === evidence.criterionId &&
            verifier.status === "succeeded",
          "INVALID_VERIFICATION",
        );
        if (verifier?.kind === "execution")
          requireContract(
            !records.some(
              (other) =>
                other.kind === "execution" &&
                other.id !== verifier.id &&
                other.taskId === v.id &&
                other.taskSpecVersion === v.specVersion &&
                other.operation === "verify" &&
                other.criterionId === evidence.criterionId &&
                other.attempt >= verifier.attempt,
            ),
            "STALE_VERIFICATION_ATTEMPT",
          );
        const criterion = v.criteria.find((c) => c.id === evidence.criterionId);
        if (criterion?.kind === "artifact" || evidence.artifactId) {
          const artifact = byId.get(evidence.artifactId ?? "");
          requireContract(
            artifact?.kind === "artifact" &&
              artifact.taskId === v.id &&
              artifact.status === "verified" &&
              artifact.sha256 === evidence.artifactSha256 &&
              artifact.verificationExecutionId === evidence.verificationExecutionId,
            "INVALID_DELIVERABLE",
          );
        } else requireContract(evidence.artifactSha256 === undefined, "UNBOUND_ARTIFACT_DIGEST");
      }
      if (v.status === "completed")
        requireContract(
          v.evidence.length > 0 &&
            v.criteria
              .filter((c) => c.required)
              .every((c) => v.evidence.some((e) => e.criterionId === c.id)),
          "MANDATORY_EVIDENCE_MISSING",
        );
      if (v.status === "completed")
        requireContract(
          !records.some(
            (other) =>
              other.kind === "execution" &&
              other.taskId === v.id &&
              ["queued", "running", "cancel_requested", "unknown"].includes(other.status),
          ),
          "EXECUTION_OUTCOME_UNRESOLVED",
        );
    } else {
      const task = byId.get(v.kind === "approval" ? v.binding.taskId : v.taskId);
      requireContract(task?.kind === "task", "TASK_MISSING");
      if (v.kind === "artifact") {
        if (v.locator)
          requireContract(
            v.locator.workspace === v.tenantId &&
              v.storageKey ===
                filesystemStorageKey(
                  v.locator.workspace,
                  v.locator.bundle,
                  v.locator.relativePath.split("/"),
                ),
            "ARTIFACT_LOCATOR_MISMATCH",
          );
        const producer = byId.get(v.producerExecutionId);
        requireContract(
          producer?.kind === "execution" &&
            producer.taskId === v.taskId &&
            producer.status === "succeeded",
          "PRODUCER_NOT_SUCCESSFUL",
        );
        if (v.status === "verified") {
          const verifier = byId.get(v.verificationExecutionId ?? "");
          requireContract(
            verifier?.kind === "execution" &&
              verifier.taskId === v.taskId &&
              verifier.operation === "verify" &&
              verifier.status === "succeeded" &&
              verifier.verifiedArtifactIds.includes(v.id) &&
              verifier.subjectSha256 === v.sha256 &&
              (verifier.startedAt ?? -1) >= v.createdAt,
            "ARTIFACT_PROOF_MISMATCH",
          );
        }
      }
      if (v.kind === "approval") {
        const execution = byId.get(v.binding.executionId);
        requireContract(
          execution?.kind === "execution" && execution.taskId === v.binding.taskId,
          "APPROVAL_EXECUTION_MISMATCH",
        );
      }
    }
  }
  for (const id of project.taskIds)
    requireContract(byId.get(id)?.kind === "task", "INCOMPLETE_SNAPSHOT");
  if (project.status === "completed")
    requireContract(
      project.requiredTaskIds.length > 0 &&
        project.requiredTaskIds.every((id) => byId.get(id)?.status === "completed"),
      "PROJECT_NOT_VERIFIED",
    );
  return records;
}
const transitions: Record<DurableRecord["kind"], Record<string, readonly string[]>> = {
  project: {
    draft: ["active", "cancelled"],
    active: ["blocked", "completed", "cancelled"],
    blocked: ["active", "cancelled"],
  },
  task: {
    pending: ["running", "blocked", "cancelled"],
    running: ["blocked", "completed", "failed", "cancelled"],
    blocked: ["running", "cancelled"],
  },
  execution: {
    queued: ["running", "cancelled", "unknown"],
    running: ["cancel_requested", "succeeded", "failed", "unknown"],
    cancel_requested: ["cancelled", "succeeded", "failed", "unknown"],
    unknown: ["running", "succeeded", "failed", "cancelled"],
  },
  artifact: { quarantined: ["verified", "rejected"] },
  approval: { pending: ["approved", "rejected", "revoked"], approved: ["consumed", "revoked"] },
};
/** CAS check; transaction adapter must ALSO validate the resulting complete graph. */
export function assertRevision(
  scope: PrincipalScope,
  beforeInput: unknown,
  afterInput: unknown,
  expectedVersion: number,
): void {
  const before = DurableRecordSchema.parse(beforeInput);
  const after = DurableRecordSchema.parse(afterInput);
  assertScope(scope, before);
  assertScope(scope, after);
  requireContract(
    before.id === after.id && before.kind === after.kind && before.createdAt === after.createdAt,
    "IMMUTABLE_IDENTITY",
  );
  requireContract(
    before.version === expectedVersion &&
      after.version === expectedVersion + 1 &&
      after.updatedAt >= before.updatedAt,
    "VERSION_CONFLICT",
  );
  requireContract(
    (transitions[before.kind][before.status] ?? []).includes(after.status),
    "ILLEGAL_TRANSITION",
  );
  const mutable = new Set(["version", "updatedAt", "status"]);
  if (before.kind === "task") mutable.add("evidence");
  if (before.kind === "execution")
    for (const key of [
      "providerJobId",
      "startedAt",
      "endedAt",
      "resultSha256",
      "subjectSha256",
      "verifiedArtifactIds",
      "errorCode",
    ])
      mutable.add(key);
  if (before.kind === "artifact") mutable.add("verificationExecutionId");
  if (before.kind === "approval")
    for (const key of ["decidedBy", "decidedAt", "consumedByExecutionId", "consumedAt"])
      mutable.add(key);
  for (const key of Object.keys(before))
    if (!mutable.has(key))
      requireContract(
        JSON.stringify(before[key as keyof typeof before]) ===
          JSON.stringify(after[key as keyof typeof after]),
        "IMMUTABLE_BINDING",
      );
  if (before.kind === "execution" && after.kind === "execution")
    for (const key of ["providerJobId", "startedAt"] as const)
      if (before[key] !== undefined)
        requireContract(before[key] === after[key], "IMMUTABLE_EXECUTION_RECEIPT");
  if (before.kind === "approval" && after.kind === "approval" && before.status !== "pending")
    requireContract(
      before.decidedBy === after.decidedBy && before.decidedAt === after.decidedAt,
      "IMMUTABLE_DECISION",
    );
}
/** Pure precondition, NOT an authorization endpoint. Load record and policy on the server. */
export function assertApprovalUsable(
  scope: PrincipalScope,
  input: unknown,
  bindingInput: unknown,
  now: number,
): void {
  const approval = DurableRecordSchema.parse(input);
  const binding = ApprovalBindingSchema.parse(bindingInput);
  Integer.parse(now);
  assertScope(scope, binding);
  assertScope(scope, approval);
  requireContract(approval.kind === "approval", "APPROVAL_REQUIRED");
  if (approval.kind !== "approval") return;
  requireContract(
    approval.status === "approved" &&
      now >= (approval.decidedAt ?? Number.POSITIVE_INFINITY) &&
      now < approval.expiresAt,
    "APPROVAL_UNUSABLE",
  );
  requireContract(
    Object.keys(binding).every(
      (key) =>
        binding[key as keyof ApprovalBinding] === approval.binding[key as keyof ApprovalBinding],
    ),
    "APPROVAL_BINDING_MISMATCH",
  );
}
export const CommandSchema = z
  .object({ ...ScopeSchema.shape, idempotencyKey: Id, requestSha256: Digest, projectId: Id })
  .strict();
export type DurableCommand = z.infer<typeof CommandSchema>;
export function assertIdempotentReplay(existingInput: unknown, incomingInput: unknown): void {
  const existing = CommandSchema.parse(existingInput);
  const incoming = CommandSchema.parse(incomingInput);
  assertScope({ tenantId: existing.tenantId, userId: existing.userId }, incoming);
  requireContract(
    existing.projectId === incoming.projectId &&
      existing.idempotencyKey === incoming.idempotencyKey &&
      existing.requestSha256 === incoming.requestSha256,
    "IDEMPOTENCY_CONFLICT",
  );
}
/** Adapter implementation must pass restart/concurrency/tenant contract tests before activation.
 * Scope comes from authenticated identity + membership policy, never the request body.
 * commit atomically performs scoped CAS, full-graph validation, command receipt and outbox;
 * exact idempotent replay returns the stored receipt; changed payload conflicts.
 * consumeApproval additionally checks live policy/revocation, consumes at most once and
 * persists dispatch intent in the SAME transaction. It must not call the provider in it.
 */
export interface DurableProjectStore {
  load(scope: PrincipalScope, projectId: string): Promise<readonly DurableRecord[] | null>;
  commit(
    command: DurableCommand,
    mutations: readonly { record: DurableRecord; expectedVersion: number | null }[],
  ): Promise<{ receiptId: string; replayed: boolean }>;
  consumeApproval(
    command: DurableCommand,
    approvalId: string,
    expectedVersion: number,
    binding: ApprovalBinding,
  ): Promise<{ dispatchIntentId: string; replayed: boolean }>;
}

/** Normalized server-side observation of an already bound provider job. */
export const ProviderObservationSchema = z
  .object({
    providerJobId: Id,
    requestSha256: Digest,
    status: z.enum(["running", "succeeded", "failed", "cancelled", "unknown"]),
    evidenceSha256: Digest,
  })
  .strict();
export type ProviderObservation = z.infer<typeof ProviderObservationSchema>;
