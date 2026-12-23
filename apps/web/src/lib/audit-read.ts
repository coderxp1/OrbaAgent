import { DatabaseSync } from "node:sqlite";
import { chatRunsDbFile } from "./chat-runs";
import type { ConnectorRunLink } from "./connector-run-links";
import { backgroundJobsDbFile } from "./jobs/store";
import { connectorOwner } from "./managed-apps";
import { skillsDatabasePath } from "./personal-skills";

/**
 * The unified audit read model (core engine F3, design §3).
 *
 * A read-only projection, not a new write path: every journal
 * keeps writing exactly what it writes today, and this module
 * normalizes their records into one event schema behind one
 * time-ordered, cursor-paginated query. It exists so a reviewer
 * (or a future unified authorizations/audit view) can answer
 * "what happened in this conversation / run / window" without
 * knowing which of the eight journals holds which fragment.
 *
 * Discipline, enforced by construction and pinned by tests:
 *
 * - **Read-only.** The module opens the source databases itself
 *   and issues only SELECTs on connections switched to
 *   `PRAGMA query_only`, under which any write would throw. It
 *   never instantiates the owning store classes (several run
 *   open-time reconciliation writes) and exports no mutating
 *   function.
 * - **Location is read, never inferred.** An event's location
 *   is the value its source record carries, normalized — or
 *   "unknown". No adapter stamps a location the source did not
 *   record; §3.2's draft mapping that would have defaulted
 *   pre-F4 job records to "cloud" is deliberately NOT applied.
 *   `auditLocationCompleteness` enumerates which sources record
 *   location at all, which is the write-side follow-up list.
 * - **Redaction is inherited.** The projection surfaces only
 *   what the sources already store (hub records are redacted by
 *   the hub vault; connector executions deliberately store no
 *   arguments) and reconstructs nothing.
 * - **Identity scoping is mandatory.** Every store query and
 *   every snapshot projector filters by (tenantId, userId);
 *   connector rows are additionally checked against the opaque
 *   owner key derived from the query identity.
 * - **Joins are marked, never faked.** Connector executions
 *   join to runs only through a recorded run link
 *   (`connector-run-links.ts`); where no link exists the event
 *   carries `runJoin: "absent"` and no run/conversation id.
 */

export type AuditActor = "user" | "agent" | "system" | "device";
export type AuditLocation = "cloud" | "worker" | "browser" | "desktop" | "unknown";

export interface AuditEvent {
  /** `${sourceSystem}:${sourceId}:${action}` — unique per event. */
  id: string;
  ts: number;
  tenantId: string;
  userId: string;
  conversationId?: string;
  runId?: string;
  actor: AuditActor;
  /** The event kind, e.g. "run_finished", "permission_decided". */
  action: string;
  /** Tool / connection / skill / job the event is about. */
  subject: string;
  /** Human text, from fields the source already stores. */
  summary: string;
  /** Operation identity (summary hash, task hash, schedule key)
   *  where the source keeps one. */
  operationIdentity?: string;
  /** Source outcome vocabulary, preserved verbatim. */
  outcome?: string;
  location: AuditLocation;
  /** Drill-down reference: the owning system and its row id. */
  sourceSystem: string;
  sourceId: string;
  /** Argument/content digest where the source keeps one. */
  digest?: string;
  /** Connector events only: whether a recorded run-join key
   *  exists for this event's job. */
  runJoin?: "present" | "absent";
}

export interface AuditQuery {
  identity: { tenantId: string; userId: string };
  conversationId?: string;
  runId?: string;
  kinds?: string[];
  since?: number;
  until?: number;
  /** Clamped to 1..500, default 100. */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface AuditPage {
  events: AuditEvent[];
  nextCursor: string | null;
}

/** Hub execution record shape (services/agent-runtime hub). The
 *  hub store is encrypted and principal-gated per connection, so
 *  hub records reach this model as an injected snapshot obtained
 *  through the hub runtime, never by opening the store here. */
export interface HubExecutionSnapshot {
  id: string;
  connectionId: string;
  tenantId: string;
  userId: string;
  agentId?: string;
  tool: string;
  argumentDigest?: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

export interface HubAuditSnapshot {
  id: string;
  tenantId: string;
  userId: string;
  connectionId: string;
  event: string;
  details?: Record<string, unknown>;
  at: number;
}

/** One row of Supabase `orba_connector_execution` (plus the
 *  `job_id` key migration 0007 added). */
export interface ConnectorExecutionSnapshot {
  id: string;
  ownerKey: string;
  toolkit: string;
  operation: string;
  outcome: string;
  /** ISO timestamp (as stored) or epoch milliseconds. */
  createdAt: string | number;
  jobId?: string | null;
}

export interface AuditSnapshots {
  hubExecutions?: HubExecutionSnapshot[];
  hubAudit?: HubAuditSnapshot[];
  connectorExecutions?: ConnectorExecutionSnapshot[];
}

// --- small coercions -------------------------------------------------------

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}
function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number(value) || 0;
}
function optNum(value: unknown): number | undefined {
  return value == null ? undefined : num(value);
}
function parseJson(value: unknown): Row | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Row) : undefined;
  } catch {
    return undefined;
  }
}
function bound(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Normalize a location value a source record carries into the
 * audit vocabulary. This is a reading of the record, not an
 * inference: the F4 job store records "device:browser" /
 * "device:desktop" for device-bound jobs, which are the
 * browser/desktop locations stated in full. Anything absent or
 * unrecognized is "unknown".
 */
export function recordedLocation(value: unknown): AuditLocation {
  switch (value) {
    case "cloud":
      return "cloud";
    case "worker":
      return "worker";
    case "browser":
    case "device:browser":
      return "browser";
    case "desktop":
    case "device:desktop":
      return "desktop";
    default:
      return "unknown";
  }
}

function makeEvent(input: {
  sourceSystem: string;
  sourceId: string;
  action: string;
  ts: number;
  tenantId: string;
  userId: string;
  actor: AuditActor;
  subject: string;
  summary: string;
  conversationId?: string;
  runId?: string;
  operationIdentity?: string;
  outcome?: string;
  location?: AuditLocation;
  digest?: string;
  runJoin?: "present" | "absent";
}): AuditEvent {
  return {
    id: `${input.sourceSystem}:${input.sourceId}:${input.action}`,
    ts: input.ts,
    tenantId: input.tenantId,
    userId: input.userId,
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    actor: input.actor,
    action: input.action,
    subject: input.subject,
    summary: bound(input.summary),
    ...(input.operationIdentity ? { operationIdentity: input.operationIdentity } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    location: input.location ?? "unknown",
    sourceSystem: input.sourceSystem,
    sourceId: input.sourceId,
    ...(input.digest ? { digest: input.digest } : {}),
    ...(input.runJoin ? { runJoin: input.runJoin } : {}),
  };
}

// --- per-source projectors (pure; fixture-testable) ------------------------

export function projectChatRunRows(rows: Row[]): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const row of rows) {
    const base = {
      sourceSystem: "chat_runs",
      sourceId: str(row.run_id),
      tenantId: str(row.tenant_id),
      userId: str(row.user_id),
      conversationId: optStr(row.conversation_id),
      runId: optStr(row.run_id),
      actor: "agent" as AuditActor,
      subject: optStr(parseJson(row.trace_json)?.profile) ?? "chat",
      // The run's text is user/assistant content and is never
      // projected; only its recorded lifecycle is.
    };
    events.push(
      makeEvent({
        ...base,
        action: "run_started",
        ts: num(row.created_at),
        summary: "Chat run started",
      }),
    );
    const finishedAt = optNum(row.finished_at);
    if (finishedAt !== undefined) {
      events.push(
        makeEvent({
          ...base,
          action: "run_finished",
          ts: finishedAt,
          summary: `Chat run ${str(row.status)}`,
          outcome: optStr(row.status),
        }),
      );
    }
  }
  return events;
}

export function projectPermissionRows(rows: {
  requests?: Row[];
  policies?: Row[];
  taskGrants?: Row[];
  outcomes?: Row[];
}): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const row of rows.requests ?? []) {
    const base = {
      sourceSystem: "permissions",
      sourceId: str(row.id),
      tenantId: str(row.tenant_id),
      userId: str(row.user_id),
      conversationId: optStr(row.conversation_id),
      runId: optStr(row.run_id),
      subject: str(row.tool),
      operationIdentity: optStr(row.summary_hash),
      digest: optStr(row.core_key),
    };
    events.push(
      makeEvent({
        ...base,
        action: "permission_requested",
        ts: num(row.created_at),
        actor: "agent",
        summary: bound(str(row.summary)),
        outcome: optStr(row.status),
      }),
    );
    const decidedAt = optNum(row.decided_at);
    if (decidedAt !== undefined && optStr(row.decision)) {
      events.push(
        makeEvent({
          ...base,
          action: "permission_decided",
          ts: decidedAt,
          actor: "user",
          summary: bound(str(row.summary)),
          outcome: optStr(row.decision),
        }),
      );
    }
    const dispatchAt = optNum(row.dispatch_at);
    if (dispatchAt !== undefined) {
      events.push(
        makeEvent({
          ...base,
          action: "permission_dispatched",
          ts: dispatchAt,
          actor: "system",
          summary: bound(optStr(row.dispatch_outcome) ?? `Dispatch ${str(row.dispatch_status)}`),
          outcome: optStr(row.dispatch_status),
        }),
      );
    }
  }
  for (const row of rows.policies ?? []) {
    events.push(
      makeEvent({
        sourceSystem: "permissions",
        sourceId: `${str(row.tool)}:policy`,
        action: "policy_changed",
        ts: num(row.updated_at),
        tenantId: str(row.tenant_id),
        userId: str(row.user_id),
        actor: "user",
        subject: str(row.tool),
        summary: `Standing policy for ${str(row.tool)} set to ${str(row.mode)}`,
        outcome: optStr(row.mode),
      }),
    );
  }
  for (const row of rows.taskGrants ?? []) {
    events.push(
      makeEvent({
        sourceSystem: "permissions",
        sourceId: `${str(row.run_id)}:${str(row.tool)}:task-grant`,
        action: "task_grant_created",
        ts: num(row.created_at),
        tenantId: str(row.tenant_id),
        userId: str(row.user_id),
        conversationId: optStr(row.conversation_id),
        runId: optStr(row.run_id),
        actor: "user",
        subject: str(row.tool),
        summary: `Task grant (${str(row.mode)}) for ${str(row.tool)} in this run`,
        outcome: optStr(row.mode),
      }),
    );
  }
  for (const row of rows.outcomes ?? []) {
    const recorded = parseJson(row.outcome_json);
    events.push(
      makeEvent({
        sourceSystem: "permissions",
        sourceId: `${str(row.tool)}:${str(row.tool_call_id)}`,
        action: "tool_executed",
        ts: num(row.created_at),
        tenantId: str(row.tenant_id),
        userId: str(row.user_id),
        actor: "agent",
        subject: str(row.tool),
        summary: `Tool ${str(row.tool)} executed (recorded outcome)`,
        operationIdentity: optStr(row.summary_hash),
        outcome: optStr(recorded?.status) ?? optStr(recorded?.outcome),
      }),
    );
  }
  return events;
}

export function projectDelegationRows(rows: Row[]): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const row of rows) {
    const base = {
      sourceSystem: "delegations",
      sourceId: str(row.id),
      tenantId: str(row.tenant_id),
      userId: str(row.user_id),
      conversationId: optStr(row.conversation_id),
      runId: optStr(row.parent_run_id),
      actor: "agent" as AuditActor,
      subject: str(row.target_profile),
      operationIdentity: optStr(row.task_hash),
      summary: `${str(row.caller_profile)} delegated to ${str(row.target_profile)}`,
    };
    events.push(makeEvent({ ...base, action: "delegation_started", ts: num(row.created_at) }));
    const finishedAt = optNum(row.finished_at);
    if (finishedAt !== undefined) {
      events.push(
        makeEvent({
          ...base,
          action: "delegation_finished",
          ts: finishedAt,
          outcome: optStr(row.status),
        }),
      );
    }
  }
  return events;
}

export function projectRouterDecisionRows(rows: Row[]): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const row of rows) {
    const intent = parseJson(row.intent_json);
    events.push(
      makeEvent({
        sourceSystem: "router",
        sourceId: str(row.decision_id),
        action: "router_decision",
        ts: num(row.created_at),
        tenantId: str(row.tenant_id),
        userId: str(row.user_id),
        conversationId: optStr(row.conversation_id),
        runId: optStr(row.run_id),
        actor: "system",
        subject:
          optStr(row.chosen_method_id) ??
          optStr(intent?.tool) ??
          optStr(intent?.capability) ??
          "router",
        summary: bound(
          `Router ${str(row.outcome)}${optStr(row.reason) ? `: ${optStr(row.reason)}` : ""}`,
        ),
        operationIdentity: optStr(intent?.summaryHash),
        outcome: optStr(row.outcome),
      }),
    );
  }
  return events;
}

export function projectSkillActivationRows(rows: Row[]): AuditEvent[] {
  return rows.map((row) =>
    makeEvent({
      sourceSystem: "skills",
      // The journal's own primary key is (tenant, owner, run,
      // skill, phase); the projected reference mirrors it.
      sourceId: `${str(row.run)}:${str(row.skill)}:${str(row.phase)}`,
      action: "skill_activated",
      ts: num(row.created),
      tenantId: str(row.tenant),
      userId: str(row.owner),
      runId: optStr(row.run),
      actor: "agent",
      subject: optStr(row.name) ?? str(row.skill),
      summary: `Skill ${optStr(row.name) ?? str(row.skill)} activated (${str(row.phase)})`,
      // Later registry generations may record an outcome on the
      // activation; surface it when the row carries one, and
      // fall back to the recorded phase when it does not.
      outcome: optStr(row.outcome) ?? optStr(row.phase),
      digest: optStr(row.sha256),
    }),
  );
}

export function projectBackgroundJobRows(rows: {
  jobs?: Row[];
  missed?: Row[];
  /** schedule_id → the schedule's own recorded location. */
  scheduleLocations?: Map<string, unknown>;
}): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const row of rows.jobs ?? []) {
    const scheduleId = optStr(row.schedule_id);
    const operationIdentity = scheduleId
      ? `sched:${scheduleId}:${num(row.occurrence_epoch)}`
      : optStr(row.idempotency_key);
    const base = {
      sourceSystem: "background_jobs",
      sourceId: str(row.job_id),
      tenantId: str(row.tenant_id),
      userId: str(row.user_id),
      actor: "system" as AuditActor,
      subject: str(row.name),
      operationIdentity,
      // The job row records its execution location (F4); a row
      // from a pre-F4 schema carries no such field and projects
      // as "unknown" via recordedLocation(undefined).
      location: recordedLocation(row.location),
    };
    events.push(
      makeEvent({
        ...base,
        action: "job_created",
        ts: num(row.created_at),
        summary: `Background job ${str(row.name)} created`,
      }),
    );
    const finishedAt = optNum(row.finished_at);
    if (finishedAt !== undefined) {
      events.push(
        makeEvent({
          ...base,
          action: "job_finished",
          ts: finishedAt,
          summary: `Background job ${str(row.name)} ${str(row.status).toLowerCase()}`,
          outcome: optStr(row.status),
        }),
      );
    }
  }
  for (const row of rows.missed ?? []) {
    const scheduleId = str(row.schedule_id);
    events.push(
      makeEvent({
        sourceSystem: "background_jobs",
        sourceId: `${scheduleId}:${num(row.occurrence_epoch)}:missed`,
        action: "job_missed",
        ts: num(row.recorded_at),
        tenantId: str(row.tenant_id),
        userId: str(row.user_id),
        actor: "system",
        subject: scheduleId,
        summary: `Scheduled occurrence missed: ${str(row.reason)}`,
        operationIdentity: `sched:${scheduleId}:${num(row.occurrence_epoch)}`,
        outcome: optStr(row.reason),
        location: recordedLocation(rows.scheduleLocations?.get(scheduleId)),
      }),
    );
  }
  return events;
}

export function projectHubRecords(records: {
  executions?: HubExecutionSnapshot[];
  audit?: HubAuditSnapshot[];
  identity: { tenantId: string; userId: string };
}): AuditEvent[] {
  const { identity } = records;
  const events: AuditEvent[] = [];
  for (const execution of records.executions ?? []) {
    if (execution.tenantId !== identity.tenantId || execution.userId !== identity.userId) continue;
    events.push(
      makeEvent({
        sourceSystem: "mcp_hub",
        sourceId: execution.id,
        action: "hub_tool_executed",
        ts: execution.finishedAt ?? execution.startedAt,
        tenantId: execution.tenantId,
        userId: execution.userId,
        actor: "agent",
        subject: execution.tool,
        summary: `Hub tool ${execution.tool} ${execution.status}`,
        outcome: execution.status,
        digest: execution.argumentDigest,
      }),
    );
  }
  for (const entry of records.audit ?? []) {
    if (entry.tenantId !== identity.tenantId || entry.userId !== identity.userId) continue;
    events.push(
      makeEvent({
        sourceSystem: "mcp_hub",
        sourceId: entry.id,
        action: `hub_${entry.event}`,
        ts: entry.at,
        tenantId: entry.tenantId,
        userId: entry.userId,
        actor: "user",
        subject: entry.connectionId,
        summary: `Hub connection ${entry.event}`,
        outcome: entry.event,
        digest: optStr(entry.details?.digest),
      }),
    );
  }
  return events;
}

export function projectConnectorExecutionRows(
  rows: ConnectorExecutionSnapshot[],
  identity: { tenantId: string; userId: string },
  linksByJobId: Map<string, ConnectorRunLink>,
): AuditEvent[] {
  const expectedOwner = connectorOwner(identity);
  const events: AuditEvent[] = [];
  for (const row of rows) {
    // Rows are fetched per owner; a row that does not belong to
    // the query identity's owner key is not projected at all.
    if (row.ownerKey !== expectedOwner) continue;
    const link = row.jobId ? linksByJobId.get(row.jobId) : undefined;
    const ts = typeof row.createdAt === "number" ? row.createdAt : Date.parse(row.createdAt) || 0;
    events.push(
      makeEvent({
        sourceSystem: "connectors",
        sourceId: row.id,
        action: "connector_executed",
        ts,
        tenantId: identity.tenantId,
        userId: identity.userId,
        conversationId: link?.conversationId ?? undefined,
        runId: link?.runId ?? undefined,
        actor: "agent",
        subject: row.operation,
        summary: `Connector ${row.toolkit} ${row.operation}`,
        outcome: row.outcome,
        // The execution record stores no arguments by design; the
        // projection surfaces that absence (no digest, no
        // operation identity) rather than reconstructing any.
        runJoin: link ? "present" : "absent",
      }),
    );
  }
  return events;
}

/**
 * Desktop bridge journal rows (core engine slice 5): the
 * server half of `/api/desktop/bridge/*` journals every task,
 * step and outcome with `location: "desktop"` recorded at the
 * source, and the client's synced journal summaries land in the
 * same table. Projected verbatim — actor and outcome are the
 * journal's own vocabulary. (Not exported: the export surface
 * of this module is pinned by its tests.)
 */
function projectDesktopBridgeRows(rows: Row[]): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const row of rows) {
    const actor = str(row.actor);
    events.push(
      makeEvent({
        sourceSystem: "desktop_bridge",
        sourceId: str(row.seq),
        action: `bridge_${str(row.kind)}`,
        ts: num(row.created_at),
        tenantId: str(row.tenant_id),
        userId: str(row.user_id),
        conversationId: optStr(row.conversation_id),
        runId: optStr(row.run_id),
        actor: (["user", "agent", "system", "device"].includes(actor)
          ? actor
          : "system") as AuditActor,
        subject: optStr(row.verb) ?? optStr(row.task_id) ?? "desktop-bridge",
        summary: str(row.summary),
        operationIdentity: optStr(row.idempotency_key),
        outcome: optStr(row.outcome),
        location: recordedLocation(row.location),
      }),
    );
  }
  return events;
}

// --- store readers (SELECT-only, query_only connections) -------------------

const ROW_CAP = 5000;

interface SourceMeta {
  available: boolean;
  /** The source schema carries a location field of its own. */
  locationFieldRecorded: boolean;
  note: string;
}

function openReadOnly(file: string | undefined): DatabaseSync | null {
  if (!file) return null;
  try {
    const db = new DatabaseSync(file);
    // Belt and braces for the read-only contract: on this
    // connection any write statement throws.
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch {
    return null;
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  try {
    return Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
    );
  } catch {
    return false;
  }
}

function selectAll(db: DatabaseSync, sql: string, ...params: unknown[]): Row[] {
  return db.prepare(sql).all(...(params as never[])) as Row[];
}

interface CollectedEvents {
  events: AuditEvent[];
  sources: Map<string, SourceMeta>;
}

function collectEvents(
  identity: { tenantId: string; userId: string },
  snapshots: AuditSnapshots,
): CollectedEvents {
  const events: AuditEvent[] = [];
  const sources = new Map<string, SourceMeta>();
  const { tenantId, userId } = identity;

  // Chat runs (+ traces for the recorded profile only).
  {
    const db = openReadOnly(chatRunsDbFile());
    let available = false;
    if (db) {
      try {
        if (tableExists(db, "chat_runs")) {
          available = true;
          events.push(
            ...projectChatRunRows(
              selectAll(
                db,
                `SELECT chat_runs.*, run_traces.trace AS trace_json FROM chat_runs
                 LEFT JOIN run_traces ON run_traces.run_id = chat_runs.run_id
                 WHERE chat_runs.tenant_id = ? AND chat_runs.user_id = ?
                 ORDER BY chat_runs.created_at DESC LIMIT ?`,
                tenantId,
                userId,
                ROW_CAP,
              ),
            ),
          );
        }
      } catch {
        /* source contributes nothing */
      } finally {
        db.close();
      }
    }
    sources.set("chat_runs", {
      available,
      locationFieldRecorded: false,
      note: "chat_runs records no location column; run events project as unknown.",
    });
  }

  // Worker state journal: permissions, delegations, router
  // decisions, connector run links — one file, several tables.
  // The links are read here, through this read-only connection:
  // the links module's own reader bootstraps its table on open,
  // which is a write this model must never perform.
  const connectorLinks = new Map<string, ConnectorRunLink>();
  const workerStateFile = process.env.ORBA_PROJECT_WORKER_STATE_DB?.trim() || undefined;
  let bridgeAvailable = false;
  {
    const db = openReadOnly(workerStateFile);
    let permissionsAvailable = false;
    let delegationsAvailable = false;
    let routerAvailable = false;
    if (db) {
      try {
        if (tableExists(db, "permission_requests")) {
          permissionsAvailable = true;
          const read = (table: string) =>
            tableExists(db, table)
              ? selectAll(
                  db,
                  `SELECT * FROM ${table} WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?`,
                  tenantId,
                  userId,
                  ROW_CAP,
                )
              : [];
          events.push(
            ...projectPermissionRows({
              requests: read("permission_requests"),
              policies: tableExists(db, "tool_policies")
                ? selectAll(
                    db,
                    "SELECT * FROM tool_policies WHERE tenant_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT ?",
                    tenantId,
                    userId,
                    ROW_CAP,
                  )
                : [],
              taskGrants: read("task_grants"),
              outcomes: read("tool_call_outcomes"),
            }),
          );
        }
        if (tableExists(db, "delegations")) {
          delegationsAvailable = true;
          events.push(
            ...projectDelegationRows(
              selectAll(
                db,
                "SELECT * FROM delegations WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?",
                tenantId,
                userId,
                ROW_CAP,
              ),
            ),
          );
        }
        if (tableExists(db, "router_decisions")) {
          routerAvailable = true;
          events.push(
            ...projectRouterDecisionRows(
              selectAll(
                db,
                "SELECT * FROM router_decisions WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?",
                tenantId,
                userId,
                ROW_CAP,
              ),
            ),
          );
        }
        if (tableExists(db, "desktop_bridge_journal")) {
          bridgeAvailable = true;
          events.push(
            ...projectDesktopBridgeRows(
              selectAll(
                db,
                "SELECT * FROM desktop_bridge_journal WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?",
                tenantId,
                userId,
                ROW_CAP,
              ),
            ),
          );
        }
        if (tableExists(db, "connector_run_links")) {
          for (const row of selectAll(
            db,
            "SELECT * FROM connector_run_links WHERE tenant_id = ? AND user_id = ? LIMIT ?",
            tenantId,
            userId,
            ROW_CAP,
          )) {
            connectorLinks.set(str(row.job_id), {
              jobId: str(row.job_id),
              tenantId: str(row.tenant_id),
              userId: str(row.user_id),
              conversationId: optStr(row.conversation_id) ?? null,
              runId: optStr(row.run_id) ?? null,
              createdAt: num(row.created_at),
            });
          }
        }
      } catch {
        /* sources contribute nothing */
      } finally {
        db.close();
      }
    }
    sources.set("permissions", {
      available: permissionsAvailable,
      locationFieldRecorded: false,
      note: "Permission records carry no location field; decisions and dispatches execute cloud-side by architecture, but the records do not say so — projected as unknown.",
    });
    sources.set("delegations", {
      available: delegationsAvailable,
      locationFieldRecorded: false,
      note: "The delegation journal records no location column.",
    });
    sources.set("router", {
      available: routerAvailable,
      locationFieldRecorded: false,
      note: "Router decisions record the intent's requested location, not where execution happened; the decision record itself carries no execution location.",
    });
  }

  // Skill activations.
  {
    const db = openReadOnly(skillsDatabasePath());
    let available = false;
    if (db) {
      try {
        if (tableExists(db, "skill_activations")) {
          available = true;
          events.push(
            ...projectSkillActivationRows(
              selectAll(
                db,
                "SELECT * FROM skill_activations WHERE tenant = ? AND owner = ? ORDER BY created DESC LIMIT ?",
                tenantId,
                userId,
                ROW_CAP,
              ),
            ),
          );
        }
      } catch {
        /* source contributes nothing */
      } finally {
        db.close();
      }
    }
    sources.set("skills", {
      available,
      locationFieldRecorded: false,
      note: "skill_activations records no location and no conversation id; activations join by run id only.",
    });
  }

  // Background jobs + schedule occurrences.
  {
    const db = openReadOnly(backgroundJobsDbFile());
    let available = false;
    let locationField = false;
    if (db) {
      try {
        if (tableExists(db, "background_jobs")) {
          available = true;
          const columns = new Set(
            (db.prepare("PRAGMA table_info(background_jobs)").all() as Row[]).map((row) =>
              str(row.name),
            ),
          );
          locationField = columns.has("location");
          const scheduleLocations = new Map<string, unknown>();
          if (tableExists(db, "schedules")) {
            for (const row of selectAll(
              db,
              "SELECT schedule_id, location FROM schedules WHERE tenant_id = ? AND user_id = ?",
              tenantId,
              userId,
            )) {
              scheduleLocations.set(str(row.schedule_id), row.location);
            }
          }
          events.push(
            ...projectBackgroundJobRows({
              jobs: selectAll(
                db,
                "SELECT * FROM background_jobs WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?",
                tenantId,
                userId,
                ROW_CAP,
              ),
              missed: tableExists(db, "schedule_missed_occurrences")
                ? selectAll(
                    db,
                    "SELECT * FROM schedule_missed_occurrences WHERE tenant_id = ? AND user_id = ? ORDER BY recorded_at DESC LIMIT ?",
                    tenantId,
                    userId,
                    ROW_CAP,
                  )
                : [],
              scheduleLocations,
            }),
          );
        }
      } catch {
        /* source contributes nothing */
      } finally {
        db.close();
      }
    }
    sources.set("background_jobs", {
      available,
      locationFieldRecorded: locationField,
      note: locationField
        ? "background_jobs records location per job (F4); the value is a store default ('cloud') for rows the F4 bootstrap migrated, an execution-time record only for jobs enqueued after it."
        : "This jobs database predates the F4 location column; job events project as unknown.",
    });
  }

  // MCP hub (injected snapshot only — see HubExecutionSnapshot).
  {
    const hasSnapshot = Boolean(snapshots.hubExecutions?.length || snapshots.hubAudit?.length);
    events.push(
      ...projectHubRecords({
        executions: snapshots.hubExecutions,
        audit: snapshots.hubAudit,
        identity,
      }),
    );
    sources.set("mcp_hub", {
      available: hasSnapshot,
      locationFieldRecorded: false,
      note: "Hub records carry no location field, and the encrypted hub store has no global read API (per-connection, principal-gated): hub events reach this model only as a snapshot injected by the hub runtime's owner.",
    });
  }

  // Connector executions (snapshot, or fetched by the async entry).
  {
    const rows = snapshots.connectorExecutions ?? [];
    events.push(...projectConnectorExecutionRows(rows, identity, connectorLinks));
    sources.set("connectors", {
      available: rows.length > 0,
      locationFieldRecorded: false,
      note: "orba_connector_execution records no location and no run/conversation key of its own; the run join exists only where a connector_run_links row was recorded at enqueue time.",
    });
  }

  // The extension journal records location at the source, but
  // no synced journal reaches this model yet, so it contributes
  // no events. The Desktop bridge journal DOES reach this model
  // (core engine slice 5): the server bridge family journals
  // into the worker state database, projected above.
  sources.set("browser_extension", {
    available: false,
    locationFieldRecorded: true,
    note: "The extension journal records location at the source; no synced read path reaches this model yet.",
  });
  sources.set("desktop_bridge", {
    available: bridgeAvailable,
    locationFieldRecorded: true,
    note: bridgeAvailable
      ? "The Desktop bridge journal (desktop_bridge_journal) records location 'desktop' at the source — server task/step/outcome entries plus the client journal summaries synced into it."
      : "The Desktop bridge journal records location at the source; no bridge journal table exists in this database yet.",
  });

  return { events, sources };
}

// --- query surface -----------------------------------------------------------

function compareEvents(a: AuditEvent, b: AuditEvent): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.sourceSystem !== b.sourceSystem) return a.sourceSystem < b.sourceSystem ? -1 : 1;
  if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
  if (a.action !== b.action) return a.action < b.action ? -1 : 1;
  return 0;
}

interface CursorTuple {
  ts: number;
  sourceSystem: string;
  sourceId: string;
  action: string;
}

function compareEventToTuple(event: AuditEvent, tuple: CursorTuple): number {
  if (event.ts !== tuple.ts) return event.ts - tuple.ts;
  if (event.sourceSystem !== tuple.sourceSystem)
    return event.sourceSystem < tuple.sourceSystem ? -1 : 1;
  if (event.sourceId !== tuple.sourceId) return event.sourceId < tuple.sourceId ? -1 : 1;
  if (event.action !== tuple.action) return event.action < tuple.action ? -1 : 1;
  return 0;
}

function encodeCursor(event: AuditEvent): string {
  const tuple: CursorTuple = {
    ts: event.ts,
    sourceSystem: event.sourceSystem,
    sourceId: event.sourceId,
    action: event.action,
  };
  return Buffer.from(JSON.stringify(tuple), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorTuple | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as CursorTuple;
    if (typeof parsed.ts !== "number" || typeof parsed.sourceSystem !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

function paginate(events: AuditEvent[], query: AuditQuery): AuditPage {
  const filtered = events.filter((event) => {
    if (query.conversationId && event.conversationId !== query.conversationId) return false;
    if (query.runId && event.runId !== query.runId) return false;
    if (query.kinds?.length && !query.kinds.includes(event.action)) return false;
    if (query.since !== undefined && event.ts < query.since) return false;
    if (query.until !== undefined && event.ts > query.until) return false;
    return true;
  });
  filtered.sort(compareEvents);
  let start = 0;
  if (query.cursor) {
    const tuple = decodeCursor(query.cursor);
    if (tuple) {
      start = filtered.findIndex((event) => compareEventToTuple(event, tuple) > 0);
      if (start === -1) start = filtered.length;
    }
  }
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
  const page = filtered.slice(start, start + limit);
  const nextCursor =
    start + limit < filtered.length && page.length ? encodeCursor(page[page.length - 1]) : null;
  return { events: page, nextCursor };
}

/**
 * Query the unified audit model over the local journals plus
 * any injected snapshots. Synchronous: connector executions and
 * hub records participate when the caller supplies them as
 * snapshots (see `queryAuditEventsAsync` for the fetching
 * variant). Read-only — see the module header.
 */
export function queryAuditEvents(query: AuditQuery, snapshots: AuditSnapshots = {}): AuditPage {
  const { events } = collectEvents(query.identity, snapshots);
  return paginate(events, query);
}

/** Fetch the identity's connector execution rows from Supabase. */
async function fetchConnectorExecutions(identity: {
  tenantId: string;
  userId: string;
}): Promise<ConnectorExecutionSnapshot[]> {
  try {
    const { connectorDataClient } = await import("./supabase/server");
    const { data, error } = await connectorDataClient()
      .from("orba_connector_execution")
      .select("id, owner_key, toolkit, operation, outcome, created_at, job_id")
      .eq("owner_key", connectorOwner(identity))
      .order("created_at", { ascending: false })
      .limit(500);
    if (error || !data) return [];
    return (data as Row[]).map((row) => ({
      id: str(row.id),
      ownerKey: str(row.owner_key),
      toolkit: str(row.toolkit),
      operation: str(row.operation),
      outcome: str(row.outcome),
      createdAt: str(row.created_at),
      jobId: optStr(row.job_id) ?? null,
    }));
  } catch {
    return [];
  }
}

/**
 * The fetching variant: connector executions are read from
 * Supabase for the query identity (or from an injected fetcher,
 * which is also how tests supply them), then the query proceeds
 * exactly as the synchronous one.
 */
export async function queryAuditEventsAsync(
  query: AuditQuery,
  deps: {
    snapshots?: AuditSnapshots;
    fetchConnectorExecutions?: (identity: {
      tenantId: string;
      userId: string;
    }) => Promise<ConnectorExecutionSnapshot[]>;
  } = {},
): Promise<AuditPage> {
  const snapshots: AuditSnapshots = { ...(deps.snapshots ?? {}) };
  if (!snapshots.connectorExecutions) {
    snapshots.connectorExecutions = await (
      deps.fetchConnectorExecutions ?? fetchConnectorExecutions
    )(query.identity).catch(() => []);
  }
  return queryAuditEvents(query, snapshots);
}

// --- location completeness ---------------------------------------------------

export interface AuditSourceCompleteness {
  sourceSystem: string;
  /** The source was readable / had records in this projection. */
  available: boolean;
  /** The source schema carries a location field of its own. */
  locationFieldRecorded: boolean;
  events: number;
  withLocation: number;
  withoutLocation: number;
  /** Recorded location values seen, by value. */
  locations: Record<string, number>;
  note: string;
}

/**
 * Enumerate, per source, whether location data exists at all —
 * the write-side follow-up list for the location field. A source
 * whose events all project "unknown" does not record location,
 * whatever its architecture implies; this report says so from
 * the records themselves.
 */
export function auditLocationCompleteness(
  identity: { tenantId: string; userId: string },
  snapshots: AuditSnapshots = {},
): AuditSourceCompleteness[] {
  const { events, sources } = collectEvents(identity, snapshots);
  const report: AuditSourceCompleteness[] = [];
  for (const [sourceSystem, meta] of sources) {
    const own = events.filter((event) => event.sourceSystem === sourceSystem);
    const locations: Record<string, number> = {};
    let withLocation = 0;
    for (const event of own) {
      if (event.location !== "unknown") {
        withLocation += 1;
        locations[event.location] = (locations[event.location] ?? 0) + 1;
      }
    }
    report.push({
      sourceSystem,
      available: meta.available,
      locationFieldRecorded: meta.locationFieldRecorded,
      events: own.length,
      withLocation,
      withoutLocation: own.length - withLocation,
      locations,
      note: meta.note,
    });
  }
  return report;
}
