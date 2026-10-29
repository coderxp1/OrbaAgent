/** Pure transaction preconditions. No persistence, provider calls or authorization grants. */
import { z } from "zod";
import {
  type ApprovalBinding,
  CommandSchema,
  ContractViolation,
  type DurableRecord,
  DurableRecordSchema,
  type PrincipalScope,
  ScopeSchema,
  assertApprovalUsable,
  assertRevision,
  assertScope,
  validateProjectGraph,
} from "./durable-contracts.js";
const Mutations = z
  .array(
    z
      .object({
        record: DurableRecordSchema,
        expectedVersion: z.number().int().positive().safe().nullable(),
      })
      .strict(),
  )
  .min(1)
  .max(1000);
const Snapshot = z.array(DurableRecordSchema).max(10000);
function requireValue(ok: boolean, code: string): void {
  if (!ok) throw new ContractViolation(code);
}
/** Initial records cannot smuggle successful executions, verified artifacts or approved grants.
 * Trusted import/backfill must have a separately reviewed path; this is not that path.
 */
export function assertInitialRecord(input: unknown): DurableRecord {
  const record = DurableRecordSchema.parse(input);
  requireValue(
    record.version === 1 && record.createdAt === record.updatedAt,
    "INVALID_INITIAL_REVISION",
  );
  const initial = {
    project: "draft",
    task: "pending",
    execution: "queued",
    artifact: "quarantined",
    approval: "pending",
  };
  requireValue(record.status === initial[record.kind], "INVALID_INITIAL_STATE");
  if (record.kind === "task")
    requireValue(
      record.specVersion === 1 && record.evidence.length === 0,
      "INITIAL_TASK_HAS_PROOF",
    );
  if (record.kind === "execution")
    requireValue(
      record.providerJobId === undefined &&
        record.startedAt === undefined &&
        record.endedAt === undefined &&
        record.resultSha256 === undefined &&
        record.subjectSha256 === undefined &&
        record.errorCode === undefined &&
        record.verifiedArtifactIds.length === 0,
      "INITIAL_EXECUTION_HAS_OUTCOME",
    );
  return record;
}
/** Evaluate inside the real adapter's transaction against its complete scoped snapshot.
 * Exact receipt replay is handled BEFORE this function by the adapter; changed payload conflicts.
 * Result is a detached proposed snapshot, NOT proof that anything was committed.
 * Adapter must verify live membership/policy, then atomically write CAS rows, receipt and outbox.
 */
export function prepareProjectCommit(
  scopeInput: PrincipalScope,
  commandInput: unknown,
  snapshotInput: readonly unknown[],
  mutationInput: unknown,
): readonly DurableRecord[] {
  const scope = ScopeSchema.parse(scopeInput);
  const command = CommandSchema.parse(commandInput);
  assertScope(scope, command);
  const snapshot = Snapshot.parse(snapshotInput);
  const mutations = Mutations.parse(mutationInput);
  if (snapshot.length > 0) validateProjectGraph(scope, snapshot);
  const result = new Map(snapshot.map((record) => [record.id, record]));
  const ids = new Set<string>();
  for (const { record, expectedVersion } of mutations) {
    requireValue(!ids.has(record.id), "DUPLICATE_MUTATION");
    ids.add(record.id);
    assertScope(scope, record);
    const projectId =
      record.kind === "project"
        ? record.id
        : record.kind === "approval"
          ? record.binding.projectId
          : record.projectId;
    requireValue(projectId === command.projectId, "COMMAND_PROJECT_MISMATCH");
    const before = result.get(record.id);
    if (expectedVersion === null) {
      requireValue(before === undefined, "CREATE_CONFLICT");
      assertInitialRecord(record);
    } else {
      requireValue(before !== undefined, "UPDATE_NOT_FOUND");
      assertRevision(scope, before, record, expectedVersion);
    }
    result.set(record.id, record);
  }
  const proposed = validateProjectGraph(scope, [...result.values()]);
  requireValue(
    proposed.some((record) => record.kind === "project" && record.id === command.projectId),
    "COMMAND_PROJECT_MISMATCH",
  );
  return proposed;
}
/** Prepare one consumed-approval mutation; not an atomic consume or policy decision.
 * A caller must use the real store's consumeApproval transaction, never dispatch from this result.
 */
export function prepareApprovalConsumption(
  scope: PrincipalScope,
  input: unknown,
  expectedVersion: number,
  binding: ApprovalBinding,
  now: number,
) {
  const approval = DurableRecordSchema.parse(input);
  assertApprovalUsable(scope, approval, binding, now);
  if (approval.kind !== "approval") throw new ContractViolation("APPROVAL_REQUIRED");
  const record = {
    ...approval,
    status: "consumed" as const,
    version: approval.version + 1,
    updatedAt: now,
    consumedAt: now,
    consumedByExecutionId: binding.executionId,
  };
  assertRevision(scope, approval, record, expectedVersion);
  return { record, expectedVersion };
}
