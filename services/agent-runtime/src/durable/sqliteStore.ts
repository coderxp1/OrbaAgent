import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type ApprovalBinding,
  ApprovalBindingSchema,
  CommandSchema,
  ContractViolation,
  type DurableCommand,
  type DurableProjectStore,
  type DurableRecord,
  DurableRecordSchema,
  type PrincipalScope,
  type ProviderObservation,
  ProviderObservationSchema,
  ScopeSchema,
  assertRevision,
  assertScope,
  validateProjectGraph,
} from "@orbaagent/shared/durable-contracts";
import {
  prepareApprovalConsumption,
  prepareProjectCommit,
} from "@orbaagent/shared/durable-transactions";
import { APPLICATION_ID, SCHEMA, SCHEMA_VERSION } from "./schema.js";

type Mutation = { record: DurableRecord; expectedVersion: number | null };
type Operation =
  | "read"
  | "mutate"
  | "decide_approval"
  | "consume_approval"
  | "dispatch"
  | "reconcile";
export interface StoreOptions {
  /** Authenticated server principal, never client body fields. */
  scope: PrincipalScope;
  /** Synchronous live server policy. No default grant. */
  authorize: (request: {
    operation: Operation;
    projectId: string;
    binding?: ApprovalBinding;
  }) => boolean;
  clock?: () => number;
}
interface IntentRow {
  id: string;
  project_id: string;
  execution_id: string;
  binding: string;
  status: "pending" | "claimed" | "submitted" | "unknown";
  lease_token: string | null;
  lease_owner: string | null;
  lease_until: number | null;
  provider_job_id: string | null;
}
export interface DispatchIntent {
  id: string;
  projectId: string;
  executionId: string;
  binding: ApprovalBinding;
  status: IntentRow["status"];
  leaseToken: string | null;
  leaseUntil: number | null;
  providerJobId: string | null;
}
function requireValue(value: boolean, code: string): void {
  if (!value) throw new ContractViolation(code);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  const result = JSON.stringify(value);
  if (result === undefined) throw new ContractViolation("INVALID_PAYLOAD");
  return result;
}
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function safeFile(file: string): string {
  requireValue(isAbsolute(file) && !file.includes("\0"), "ABSOLUTE_DATABASE_PATH_REQUIRED");
  return join(realpathSync(dirname(file)), basename(file));
}
/** Explicit opt-in disk adapter. Importing it never opens a database.
 * Single-node SQLite; no multi-host durability or production activation claimed. */
export class SqliteProjectStore implements DurableProjectStore {
  private readonly db: DatabaseSync;
  private readonly options: StoreOptions;
  private readonly scope: PrincipalScope;
  private readonly clock: () => number;
  private constructor(file: string, options: StoreOptions) {
    this.scope = ScopeSchema.parse(options.scope);
    this.options = options;
    this.clock = options.clock ?? Date.now;
    requireValue(typeof options.authorize === "function", "LIVE_POLICY_REQUIRED");
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
    );
  }
  static createIsolated(file: string, options: StoreOptions): SqliteProjectStore {
    ScopeSchema.parse(options.scope);
    requireValue(typeof options.authorize === "function", "LIVE_POLICY_REQUIRED");
    const target = safeFile(file);
    const fd = openSync(target, "wx", 0o600);
    closeSync(fd);
    const store = new SqliteProjectStore(target, options);
    try {
      store.db.exec("PRAGMA journal_mode=WAL;");
      store.transaction(() => {
        store.db.exec(SCHEMA);
        store.db.exec(
          `PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION};`,
        );
      });
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }
  static openExisting(file: string, options: StoreOptions): SqliteProjectStore {
    const target = safeFile(file);
    const stat = lstatSync(target);
    requireValue(stat.isFile() && !stat.isSymbolicLink(), "REGULAR_DATABASE_REQUIRED");
    const probe = new DatabaseSync(target, { readOnly: true });
    try {
      requireValue(
        probe.prepare("PRAGMA application_id").get()?.application_id === APPLICATION_ID &&
          probe.prepare("PRAGMA user_version").get()?.user_version === SCHEMA_VERSION,
        "UNSUPPORTED_DATABASE_NO_AUTOMIGRATION",
      );
    } finally {
      probe.close();
    }
    return new SqliteProjectStore(target, options);
  }
  close(): void {
    this.db.close();
  }
  private now(): number {
    const now = this.clock();
    requireValue(Number.isSafeInteger(now) && now >= 0, "INVALID_SERVER_CLOCK");
    return now;
  }
  private allow(operation: Operation, projectId: string, binding?: ApprovalBinding): void {
    requireValue(
      this.options.authorize({ operation, projectId, binding }) === true,
      "POLICY_DENIED",
    );
  }
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private read(projectId: string): DurableRecord[] {
    const rows = this.db
      .prepare(
        "SELECT body FROM records WHERE tenant_id=? AND user_id=? AND project_id=? ORDER BY record_id",
      )
      .all(this.scope.tenantId, this.scope.userId, projectId);
    const records = rows.map((row) => DurableRecordSchema.parse(JSON.parse(String(row.body))));
    if (records.length) validateProjectGraph(this.scope, records);
    return records;
  }
  async load(scope: PrincipalScope, projectId: string): Promise<readonly DurableRecord[] | null> {
    assertScope(this.scope, scope);
    this.allow("read", projectId);
    const rows = this.read(projectId);
    return rows.length ? rows : null;
  }
  private command(input: DurableCommand): DurableCommand {
    const value = CommandSchema.parse(input);
    assertScope(this.scope, value);
    return value;
  }
  private replay(
    command: DurableCommand,
    operation: string,
    payload: unknown,
  ): Record<string, string> | null {
    const row = this.db
      .prepare(
        "SELECT * FROM receipts WHERE tenant_id=? AND user_id=? AND project_id=? AND command_key=?",
      )
      .get(this.scope.tenantId, this.scope.userId, command.projectId, command.idempotencyKey);
    if (!row) return null;
    requireValue(
      row.operation === operation &&
        row.request_sha256 === command.requestSha256 &&
        row.payload_sha256 === digest(payload),
      "IDEMPOTENCY_CONFLICT",
    );
    return JSON.parse(String(row.outcome));
  }
  private receipt(
    command: DurableCommand,
    operation: string,
    payload: unknown,
    outcome: Record<string, string>,
  ): void {
    this.db
      .prepare("INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?)")
      .run(
        this.scope.tenantId,
        this.scope.userId,
        command.projectId,
        command.idempotencyKey,
        command.requestSha256,
        digest(payload),
        outcome.receiptId ?? outcome.dispatchIntentId,
        operation,
        JSON.stringify(outcome),
      );
  }
  private audit(projectId: string, operation: string, subjectId: string): void {
    this.db
      .prepare(
        "INSERT INTO audit(tenant_id,user_id,project_id,operation,subject_id,at) VALUES(?,?,?,?,?,?)",
      )
      .run(this.scope.tenantId, this.scope.userId, projectId, operation, subjectId, this.now());
  }
  private write(projectId: string, mutations: readonly Mutation[]): void {
    this.db
      .prepare("INSERT OR IGNORE INTO projects VALUES(?,?,?)")
      .run(this.scope.tenantId, this.scope.userId, projectId);
    for (const { record, expectedVersion } of mutations) {
      const body = JSON.stringify(record);
      if (expectedVersion === null)
        this.db
          .prepare("INSERT INTO records VALUES(?,?,?,?,?,?,?)")
          .run(
            this.scope.tenantId,
            this.scope.userId,
            projectId,
            record.id,
            record.kind,
            record.version,
            body,
          );
      else {
        const result = this.db
          .prepare(
            "UPDATE records SET version=?,body=? WHERE tenant_id=? AND user_id=? AND project_id=? AND record_id=? AND version=?",
          )
          .run(
            record.version,
            body,
            this.scope.tenantId,
            this.scope.userId,
            projectId,
            record.id,
            expectedVersion,
          );
        requireValue(Number(result.changes) === 1, "VERSION_CONFLICT");
      }
    }
  }
  async commit(
    input: DurableCommand,
    mutations: readonly Mutation[],
  ): Promise<{ receiptId: string; replayed: boolean }> {
    const command = this.command(input);
    return this.transaction(() => {
      this.allow("mutate", command.projectId);
      const prior = this.replay(command, "commit", mutations);
      if (prior) return { receiptId: prior.receiptId, replayed: true };
      requireValue(
        mutations.every((m) => m.record.kind !== "approval" || m.expectedVersion === null),
        "USE_SERVER_APPROVAL_METHOD",
      );
      const prepared = prepareProjectCommit(
        this.scope,
        command,
        this.read(command.projectId),
        mutations,
      );
      this.write(
        command.projectId,
        mutations.map((m) => ({ ...m, record: prepared.find((r) => r.id === m.record.id)! })),
      );
      const receiptId = randomUUID();
      this.audit(command.projectId, "commit", receiptId);
      this.receipt(command, "commit", mutations, { receiptId });
      return { receiptId, replayed: false };
    });
  }
  async decideApproval(
    input: DurableCommand,
    id: string,
    expectedVersion: number,
    decision: "approved" | "rejected" | "revoked",
  ): Promise<{ receiptId: string; replayed: boolean }> {
    const command = this.command(input);
    const payload = { id, expectedVersion, decision };
    requireValue(["approved", "rejected", "revoked"].includes(decision), "INVALID_DECISION");
    return this.transaction(() => {
      const snapshot = this.read(command.projectId);
      const before = snapshot.find((r) => r.id === id);
      requireValue(before?.kind === "approval", "NOT_FOUND");
      if (before?.kind !== "approval") throw new ContractViolation("NOT_FOUND");
      this.allow("decide_approval", command.projectId, before.binding);
      const prior = this.replay(command, "decide", payload);
      if (prior) return { receiptId: prior.receiptId, replayed: true };
      const now = this.now();
      requireValue(decision === "revoked" || now < before.expiresAt, "APPROVAL_EXPIRED");
      const record = {
        ...before,
        status: decision,
        version: before.version + 1,
        updatedAt: now,
        decidedBy: before.decidedBy ?? this.scope.userId,
        decidedAt: before.decidedAt ?? now,
      };
      const mutation = { record, expectedVersion };
      prepareProjectCommit(this.scope, command, snapshot, [mutation]);
      this.write(command.projectId, [mutation]);
      const receiptId = randomUUID();
      this.audit(command.projectId, "decide_approval", id);
      this.receipt(command, "decide", payload, { receiptId });
      return { receiptId, replayed: false };
    });
  }
  async consumeApproval(
    input: DurableCommand,
    id: string,
    expectedVersion: number,
    bindingInput: ApprovalBinding,
  ): Promise<{ dispatchIntentId: string; replayed: boolean }> {
    const command = this.command(input);
    const binding = ApprovalBindingSchema.parse(bindingInput);
    assertScope(this.scope, binding);
    const payload = { id, expectedVersion, binding };
    requireValue(command.projectId === binding.projectId, "COMMAND_PROJECT_MISMATCH");
    return this.transaction(() => {
      this.allow("consume_approval", command.projectId, binding);
      const prior = this.replay(command, "consume", payload);
      if (prior) return { dispatchIntentId: prior.dispatchIntentId, replayed: true };
      const snapshot = this.read(command.projectId);
      const approval = snapshot.find((r) => r.id === id);
      const execution = snapshot.find((r) => r.id === binding.executionId);
      requireValue(
        execution?.kind === "execution" && execution.status === "queued",
        "EXECUTION_NOT_QUEUED",
      );
      requireValue(
        snapshot.some((r) => r.kind === "project" && r.status === "active") &&
          snapshot.some(
            (r) => r.kind === "task" && r.id === binding.taskId && r.status === "running",
          ),
        "PROJECT_TASK_NOT_ACTIVE",
      );
      const mutation = prepareApprovalConsumption(
        this.scope,
        approval,
        expectedVersion,
        binding,
        this.now(),
      );
      requireValue(
        execution?.kind === "execution" && execution.requestSha256 === binding.argumentsSha256,
        "EXECUTION_ARGUMENT_MISMATCH",
      );
      prepareProjectCommit(this.scope, command, snapshot, [mutation]);
      this.write(command.projectId, [mutation]);
      const dispatchIntentId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO dispatch_intents(id,tenant_id,user_id,project_id,execution_id,binding,status) VALUES(?,?,?,?,?,?,'pending')",
        )
        .run(
          dispatchIntentId,
          this.scope.tenantId,
          this.scope.userId,
          command.projectId,
          binding.executionId,
          JSON.stringify(binding),
        );
      this.audit(command.projectId, "consume_approval", id);
      this.receipt(command, "consume", payload, { dispatchIntentId });
      return { dispatchIntentId, replayed: false };
    });
  }
  private present(row: IntentRow, includeLease = false): DispatchIntent {
    return {
      id: row.id,
      projectId: row.project_id,
      executionId: row.execution_id,
      binding: ApprovalBindingSchema.parse(JSON.parse(row.binding)),
      status: row.status,
      leaseToken: includeLease ? row.lease_token : null,
      leaseUntil: row.lease_until,
      providerJobId: row.provider_job_id,
    };
  }
  async listDispatches(scope: PrincipalScope, projectId: string): Promise<DispatchIntent[]> {
    assertScope(this.scope, scope);
    this.allow("read", projectId);
    return (
      this.db
        .prepare(
          "SELECT * FROM dispatch_intents WHERE tenant_id=? AND user_id=? AND project_id=? ORDER BY id",
        )
        .all(this.scope.tenantId, this.scope.userId, projectId) as unknown as IntentRow[]
    ).map((r) => this.present(r));
  }
  async auditLog(scope: PrincipalScope, projectId: string) {
    assertScope(this.scope, scope);
    this.allow("read", projectId);
    return this.db
      .prepare(
        "SELECT sequence,operation,subject_id,at FROM audit WHERE tenant_id=? AND user_id=? AND project_id=? ORDER BY sequence",
      )
      .all(this.scope.tenantId, this.scope.userId, projectId);
  }
  private intent(id: string): IntentRow {
    const row = this.db
      .prepare("SELECT * FROM dispatch_intents WHERE id=? AND tenant_id=? AND user_id=?")
      .get(id, this.scope.tenantId, this.scope.userId) as unknown as IntentRow | undefined;
    if (!row) throw new ContractViolation("NOT_FOUND");
    return row;
  }
  async claimNextDispatch(
    scope: PrincipalScope,
    projectId: string,
    workerId: string,
    leaseMs = 30000,
  ): Promise<DispatchIntent | null> {
    assertScope(this.scope, scope);
    requireValue(
      /^[A-Za-z0-9_.:-]{1,128}$/.test(workerId) &&
        Number.isSafeInteger(leaseMs) &&
        leaseMs > 0 &&
        leaseMs <= 60000,
      "INVALID_LEASE",
    );
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT * FROM dispatch_intents WHERE tenant_id=? AND user_id=? AND project_id=? AND status='pending' ORDER BY id LIMIT 1",
        )
        .get(this.scope.tenantId, this.scope.userId, projectId) as unknown as IntentRow | undefined;
      if (!row) {
        this.allow("dispatch", projectId);
        return null;
      }
      const binding = ApprovalBindingSchema.parse(JSON.parse(row.binding));
      this.allow("dispatch", projectId, binding);
      const snapshot = this.read(projectId);
      const now = this.now();
      requireValue(
        snapshot.some(
          (r) => r.kind === "execution" && r.id === row.execution_id && r.status === "queued",
        ) &&
          snapshot.some(
            (r) => r.kind === "task" && r.id === binding.taskId && r.status === "running",
          ) &&
          snapshot.some((r) => r.kind === "project" && r.status === "active"),
        "DISPATCH_STATE_NOT_ACTIVE",
      );
      requireValue(
        snapshot.some(
          (r) =>
            r.kind === "approval" &&
            r.status === "consumed" &&
            r.consumedByExecutionId === row.execution_id &&
            r.expiresAt > now &&
            digest(r.binding) === digest(binding),
        ),
        "CONSUMED_GRANT_UNUSABLE",
      );
      const token = randomUUID();
      this.db
        .prepare(
          "UPDATE dispatch_intents SET status='claimed',lease_token=?,lease_owner=?,lease_until=? WHERE id=? AND tenant_id=? AND user_id=? AND status='pending'",
        )
        .run(token, workerId, now + leaseMs, row.id, this.scope.tenantId, this.scope.userId);
      this.audit(projectId, "dispatch_claim", row.id);
      return this.present(this.intent(row.id), true);
    });
  }
  private executionState(
    row: IntentRow,
    status: "running" | "unknown",
    providerJobId?: string,
  ): void {
    const snapshot = this.read(row.project_id);
    const before = snapshot.find((r) => r.id === row.execution_id);
    if (before?.kind !== "execution") throw new ContractViolation("EXECUTION_MISSING");
    const now = this.now();
    const record = {
      ...before,
      status,
      version: before.version + 1,
      updatedAt: now,
      ...(status === "running" ? { providerJobId, startedAt: now } : {}),
    };
    assertRevision(this.scope, before, record, before.version);
    validateProjectGraph(
      this.scope,
      snapshot.map((r) => (r.id === before.id ? record : r)),
    );
    this.write(row.project_id, [{ record, expectedVersion: before.version }]);
  }
  async acknowledgeDispatch(
    scope: PrincipalScope,
    id: string,
    leaseToken: string,
    providerJobId: string,
  ): Promise<DispatchIntent> {
    assertScope(this.scope, scope);
    requireValue(
      /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(providerJobId),
      "INVALID_PROVIDER_RECEIPT",
    );
    return this.transaction(() => {
      const row = this.intent(id);
      this.allow("dispatch", row.project_id, ApprovalBindingSchema.parse(JSON.parse(row.binding)));
      requireValue(row.lease_token === leaseToken, "LEASE_MISMATCH");
      if (row.status === "submitted") {
        requireValue(row.provider_job_id === providerJobId, "PROVIDER_RECEIPT_CONFLICT");
        return this.present(row);
      }
      requireValue(
        row.status === "claimed" && (row.lease_until ?? 0) > this.now(),
        "LEASE_EXPIRED_OR_UNCERTAIN",
      );
      this.executionState(row, "running", providerJobId);
      this.db
        .prepare(
          "UPDATE dispatch_intents SET status='submitted',provider_job_id=? WHERE id=? AND tenant_id=? AND user_id=?",
        )
        .run(providerJobId, id, this.scope.tenantId, this.scope.userId);
      this.audit(row.project_id, "provider_receipt", id);
      return this.present(this.intent(id));
    });
  }
  /** Expired claims are uncertain, NEVER requeued: the provider may have accepted work. */
  async recoverExpiredClaims(scope: PrincipalScope, projectId: string): Promise<number> {
    assertScope(this.scope, scope);
    return this.transaction(() => {
      this.allow("dispatch", projectId);
      const rows = this.db
        .prepare(
          "SELECT * FROM dispatch_intents WHERE tenant_id=? AND user_id=? AND project_id=? AND status='claimed' AND lease_until<=?",
        )
        .all(
          this.scope.tenantId,
          this.scope.userId,
          projectId,
          this.now(),
        ) as unknown as IntentRow[];
      for (const row of rows) {
        this.executionState(row, "unknown");
        this.db
          .prepare(
            "UPDATE dispatch_intents SET status='unknown' WHERE id=? AND tenant_id=? AND user_id=?",
          )
          .run(row.id, this.scope.tenantId, this.scope.userId);
        this.audit(projectId, "dispatch_outcome_unknown", row.id);
      }
      return rows.length;
    });
  }

  /** Definite provider rejection (HTTP 4xx before any task existed): the execution ends as
   * cancelled with an error code and the intent loses its lease. Nothing is ever resubmitted. */
  async rejectDispatch(
    scope: PrincipalScope,
    id: string,
    leaseToken: string,
    errorCode: string,
  ): Promise<DispatchIntent> {
    assertScope(this.scope, scope);
    requireValue(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(errorCode), "INVALID_ERROR_CODE");
    return this.transaction(() => {
      const row = this.intent(id);
      this.allow("dispatch", row.project_id, ApprovalBindingSchema.parse(JSON.parse(row.binding)));
      requireValue(row.lease_token === leaseToken, "LEASE_MISMATCH");
      requireValue(
        row.status === "claimed" && (row.lease_until ?? 0) > this.now(),
        "LEASE_EXPIRED_OR_UNCERTAIN",
      );
      const snapshot = this.read(row.project_id);
      const before = snapshot.find((r) => r.id === row.execution_id);
      if (before?.kind !== "execution") throw new ContractViolation("EXECUTION_MISSING");
      const now = this.now();
      const record = {
        ...before,
        status: "cancelled" as const,
        version: before.version + 1,
        updatedAt: now,
        endedAt: now,
        errorCode,
      };
      assertRevision(this.scope, before, record, before.version);
      validateProjectGraph(
        this.scope,
        snapshot.map((r) => (r.id === before.id ? record : r)),
      );
      this.write(row.project_id, [{ record, expectedVersion: before.version }]);
      this.db
        .prepare(
          "UPDATE dispatch_intents SET status='unknown',lease_token=NULL,lease_until=NULL WHERE id=? AND tenant_id=? AND user_id=?",
        )
        .run(id, this.scope.tenantId, this.scope.userId);
      this.audit(row.project_id, "dispatch_rejected", id);
      return this.present(this.intent(id));
    });
  }
  /** Transport uncertainty after a submission attempt: mark unknown NOW instead of waiting for
   * the lease to expire. The provider may have accepted work; recovery binds, never resubmits. */
  async markDispatchUncertain(
    scope: PrincipalScope,
    id: string,
    leaseToken: string,
  ): Promise<DispatchIntent> {
    assertScope(this.scope, scope);
    return this.transaction(() => {
      const row = this.intent(id);
      this.allow("dispatch", row.project_id, ApprovalBindingSchema.parse(JSON.parse(row.binding)));
      requireValue(row.lease_token === leaseToken, "LEASE_MISMATCH");
      if (row.status === "unknown") return this.present(row);
      requireValue(row.status === "claimed", "DISPATCH_NOT_CLAIMED");
      this.executionState(row, "unknown");
      this.db
        .prepare(
          "UPDATE dispatch_intents SET status='unknown' WHERE id=? AND tenant_id=? AND user_id=?",
        )
        .run(id, this.scope.tenantId, this.scope.userId);
      this.audit(row.project_id, "dispatch_outcome_unknown", id);
      return this.present(this.intent(id));
    });
  }
  /** Operator-driven recovery: bind a provider task that was proven (out of band, by exact
   * request identity) to belong to an uncertain intent. Refuses intents that already hold a
   * receipt and intents whose execution already ended. */
  async bindRecoveredReceipt(
    scope: PrincipalScope,
    id: string,
    providerJobId: string,
  ): Promise<DispatchIntent> {
    assertScope(this.scope, scope);
    requireValue(
      /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(providerJobId),
      "INVALID_PROVIDER_RECEIPT",
    );
    return this.transaction(() => {
      const row = this.intent(id);
      this.allow("dispatch", row.project_id, ApprovalBindingSchema.parse(JSON.parse(row.binding)));
      if (row.status === "submitted") {
        requireValue(row.provider_job_id === providerJobId, "PROVIDER_RECEIPT_CONFLICT");
        return this.present(row);
      }
      requireValue(row.status === "unknown" && row.provider_job_id === null, "NOT_RECOVERABLE");
      const snapshot = this.read(row.project_id);
      const before = snapshot.find((r) => r.id === row.execution_id);
      if (before?.kind !== "execution") throw new ContractViolation("EXECUTION_MISSING");
      requireValue(before.status === "unknown", "EXECUTION_NOT_UNCERTAIN");
      this.executionState(row, "running", providerJobId);
      this.db
        .prepare(
          "UPDATE dispatch_intents SET status='submitted',provider_job_id=? WHERE id=? AND tenant_id=? AND user_id=?",
        )
        .run(providerJobId, id, this.scope.tenantId, this.scope.userId);
      this.audit(row.project_id, "provider_receipt_recovered", id);
      return this.present(this.intent(id));
    });
  }

  async findVerifiedArtifact(
    scope: PrincipalScope,
    storageKey: string,
  ): Promise<DurableRecord | null> {
    assertScope(this.scope, scope);
    requireValue(/^[a-f0-9]{64}$/.test(storageKey), "INVALID_STORAGE_KEY");
    const rows = this.db
      .prepare(
        "SELECT project_id,body FROM records WHERE tenant_id=? AND user_id=? AND kind='artifact' AND json_extract(body,'$.storageKey')=?",
      )
      .all(this.scope.tenantId, this.scope.userId, storageKey);
    requireValue(rows.length <= 1, "AMBIGUOUS_ARTIFACT_OWNERSHIP");
    if (!rows.length) return null;
    this.allow("read", String(rows[0].project_id));
    const record = DurableRecordSchema.parse(JSON.parse(String(rows[0].body)));
    return record.kind === "artifact" && record.status === "verified" ? record : null;
  }
  async listProjects(scope: PrincipalScope, limit = 20, offset = 0) {
    assertScope(this.scope, scope);
    requireValue(
      Number.isSafeInteger(limit) &&
        limit >= 1 &&
        limit <= 100 &&
        Number.isSafeInteger(offset) &&
        offset >= 0 &&
        offset <= 10000,
      "INVALID_PAGINATION",
    );
    const rows = this.db
      .prepare(
        "SELECT record_id FROM records WHERE tenant_id=? AND user_id=? AND kind='project' ORDER BY json_extract(body,'$.createdAt') DESC,record_id ASC LIMIT ? OFFSET ?",
      )
      .all(this.scope.tenantId, this.scope.userId, limit, offset);
    return rows.map((row) => {
      const id = String(row.record_id);
      this.allow("read", id);
      const project = this.read(id).find((r) => r.kind === "project");
      if (!project) throw new ContractViolation("INVALID_PROJECT");
      return project;
    });
  }
  async getDispatch(scope: PrincipalScope, id: string): Promise<DispatchIntent> {
    assertScope(this.scope, scope);
    const row = this.intent(id);
    this.allow("read", row.project_id);
    return this.present(row);
  }
  /** Server-worker observation only: no client-authored evidence and no submission.
   * Reconcile exclusively an already bound provider receipt. Receipt-less uncertainty
   * requires explicit operator recovery; a guessed job ID is never adopted.
   * Provider success is not artifact verification or Project/Task completion.
   */
  async reconcileProvider(
    input: DurableCommand,
    id: string,
    expectedExecutionVersion: number,
    observationInput: ProviderObservation,
  ): Promise<{ receiptId: string; replayed: boolean; executionStatus: string }> {
    const command = this.command(input);
    const observation = ProviderObservationSchema.parse(observationInput);
    requireValue(
      Number.isSafeInteger(expectedExecutionVersion) && expectedExecutionVersion > 0,
      "INVALID_EXPECTED_VERSION",
    );
    const payload = { id, observation };
    return this.transaction(() => {
      const row = this.intent(id);
      requireValue(row.project_id === command.projectId, "COMMAND_PROJECT_MISMATCH");
      this.allow("reconcile", row.project_id, ApprovalBindingSchema.parse(JSON.parse(row.binding)));
      requireValue(
        row.provider_job_id !== null && row.provider_job_id === observation.providerJobId,
        "UNBOUND_OR_WRONG_PROVIDER_RECEIPT",
      );
      const prior = this.replay(command, "reconcile", payload);
      if (prior)
        return {
          receiptId: prior.receiptId,
          replayed: true,
          executionStatus: prior.executionStatus,
        };
      requireValue(
        row.status === "submitted" || row.status === "unknown",
        "DISPATCH_NOT_SUBMITTED",
      );
      const snapshot = this.read(row.project_id);
      const before = snapshot.find((r) => r.id === row.execution_id);
      if (before?.kind !== "execution") throw new ContractViolation("EXECUTION_MISSING");
      requireValue(before.version === expectedExecutionVersion, "VERSION_CONFLICT");
      requireValue(
        before.providerJobId === observation.providerJobId &&
          before.requestSha256 === observation.requestSha256,
        "EXECUTION_RECEIPT_MISMATCH",
      );
      const effectiveStatus =
        before.status === "cancel_requested" && ["running", "unknown"].includes(observation.status)
          ? "cancel_requested"
          : observation.status;
      const terminal = ["succeeded", "failed", "cancelled"].includes(before.status);
      if (terminal) requireValue(before.status === effectiveStatus, "TERMINAL_PROVIDER_CONFLICT");
      const now = this.now();
      requireValue(now >= before.updatedAt, "NON_MONOTONIC_OBSERVATION");
      if (before.status !== effectiveStatus) {
        const ended = ["succeeded", "failed", "cancelled"].includes(effectiveStatus);
        const record: Extract<DurableRecord, { kind: "execution" }> = {
          ...before,
          status: effectiveStatus,
          version: before.version + 1,
          updatedAt: now,
          ...(ended ? { endedAt: now } : {}),
          ...(observation.status === "succeeded"
            ? { resultSha256: observation.evidenceSha256 }
            : {}),
          errorCode: effectiveStatus === "failed" ? "PROVIDER_FAILED" : undefined,
        };
        assertRevision(this.scope, before, record, expectedExecutionVersion);
        validateProjectGraph(
          this.scope,
          snapshot.map((r) => (r.id === before.id ? record : r)),
        );
        this.write(row.project_id, [{ record, expectedVersion: expectedExecutionVersion }]);
      } else {
        if (before.status === "succeeded")
          requireValue(
            before.resultSha256 === observation.evidenceSha256,
            "PROVIDER_EVIDENCE_CONFLICT",
          );
        // Fence older in-flight polls even when this observation keeps the state.
        const observed = DurableRecordSchema.parse({
          ...before,
          version: before.version + 1,
          updatedAt: now,
        });
        validateProjectGraph(
          this.scope,
          snapshot.map((record) => (record.id === before.id ? observed : record)),
        );
        this.write(row.project_id, [{ record: observed, expectedVersion: before.version }]);
      }
      this.db
        .prepare("UPDATE dispatch_intents SET status=? WHERE id=? AND tenant_id=? AND user_id=?")
        .run(
          observation.status === "unknown" ? "unknown" : "submitted",
          id,
          this.scope.tenantId,
          this.scope.userId,
        );
      const receiptId = randomUUID();
      const executionStatus = effectiveStatus;
      this.audit(row.project_id, `provider_observation_${executionStatus}`, id);
      this.receipt(command, "reconcile", payload, { receiptId, executionStatus });
      return { receiptId, replayed: false, executionStatus };
    });
  }

  async getDispatchForReconciliation(scope: PrincipalScope, id: string): Promise<DispatchIntent> {
    const intent = await this.getDispatch(scope, id);
    this.allow("reconcile", intent.projectId, intent.binding);
    return intent;
  }
}

export type { ProviderObservation } from "@orbaagent/shared/durable-contracts";
