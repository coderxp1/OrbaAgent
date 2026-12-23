import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskPlanSchema, type TaskPlan } from "@orbaagent/shared";

/**
 * Durable, tenant-scoped task plan journal.
 *
 * TaskPlanManager keeps plans in memory; this store is the write-through
 * journal that lets a plan survive a process restart. It follows the same
 * patterns as MediaJobStore: its own SQLite file, WAL mode, a per-process
 * `serverInstance`, and orphan marking on open.
 *
 * Restart semantics: a plan that was still open (planning / in_progress /
 * verifying) under a *different* server instance is restored as
 * `interrupted`. Any step it recorded as `running` has an unknown outcome —
 * the process died somewhere inside it — so the step is marked `interrupted`
 * too and is never silently re-executed: it only moves again when a caller
 * explicitly updates it. Steps that completed keep their verification
 * evidence (`resultEvidence`) untouched. Terminal plans (completed, failed,
 * cancelled) are never rewritten.
 */
const OPEN_PLAN_STATUSES = ["planning", "in_progress", "verifying"] as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS task_plans (
  plan_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  scope_key TEXT,
  status TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  server_instance TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_plans_workspace ON task_plans(workspace_id, updated_at);
CREATE INDEX IF NOT EXISTS task_plans_scope ON task_plans(scope_key, updated_at);
`;

export interface StoredTaskPlan {
  plan: TaskPlan;
  /** Scope key (tenant/user/run) that owns the plan, when it was created scoped. */
  scopeKey: string | null;
}

export class TaskPlanStore {
  private readonly db: DatabaseSync;
  readonly serverInstance: string;

  private constructor(db: DatabaseSync, serverInstance: string) {
    this.db = db;
    this.serverInstance = serverInstance;
  }

  static open(file: string, options: { serverInstance?: string } = {}): TaskPlanStore {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(SCHEMA);
    const store = new TaskPlanStore(db, options.serverInstance ?? `web_${randomUUID()}`);
    store.markOrphansInterrupted();
    return store;
  }

  close() {
    this.db.close();
  }

  /**
   * Open plans owned by a previous process instance become `interrupted`,
   * with any `running` step marked `interrupted` (unknown outcome). The
   * rewritten JSON is what a later restore reads, so the interruption is
   * itself durable and idempotent across further restarts.
   */
  private markOrphansInterrupted() {
    const placeholders = OPEN_PLAN_STATUSES.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT plan_id, plan_json FROM task_plans
         WHERE status IN (${placeholders}) AND server_instance<>?`,
      )
      .all(...OPEN_PLAN_STATUSES, this.serverInstance) as Array<{
      plan_id: string;
      plan_json: string;
    }>;
    const now = Date.now();
    for (const row of rows) {
      let plan: TaskPlan;
      try {
        plan = TaskPlanSchema.parse(JSON.parse(row.plan_json));
      } catch {
        continue; // A row we cannot parse is left untouched rather than destroyed.
      }
      const interruptedAt = new Date(now).toISOString();
      plan.status = "interrupted";
      plan.currentStepId = undefined;
      plan.updatedAt = interruptedAt;
      for (const step of plan.steps) {
        if (step.status === "running") {
          step.status = "interrupted";
          step.error =
            step.error ??
            "Interrupted: the process stopped while this step was running; its outcome is unknown and it was not re-executed.";
        }
      }
      this.db
        .prepare(
          "UPDATE task_plans SET status='interrupted', plan_json=?, updated_at=? WHERE plan_id=?",
        )
        .run(JSON.stringify(plan), now, row.plan_id);
    }
  }

  /** Insert or replace the durable record for a plan (write-through). */
  save(plan: TaskPlan, scopeKey?: string | null): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO task_plans (plan_id, workspace_id, scope_key, status, plan_json, server_instance, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(plan_id) DO UPDATE SET
           workspace_id=excluded.workspace_id,
           scope_key=COALESCE(excluded.scope_key, task_plans.scope_key),
           status=excluded.status,
           plan_json=excluded.plan_json,
           server_instance=excluded.server_instance,
           updated_at=excluded.updated_at`,
      )
      .run(
        plan.planId,
        plan.workspaceId,
        scopeKey ?? null,
        plan.status,
        JSON.stringify(plan),
        this.serverInstance,
        now,
        now,
      );
  }

  get(planId: string): StoredTaskPlan | undefined {
    const row = this.db
      .prepare("SELECT plan_json, scope_key FROM task_plans WHERE plan_id=?")
      .get(planId) as { plan_json: string; scope_key: string | null } | undefined;
    if (!row) return undefined;
    return { plan: TaskPlanSchema.parse(JSON.parse(row.plan_json)), scopeKey: row.scope_key };
  }

  /** Most recently updated non-terminal plan for a workspace, if any. */
  latestOpenForWorkspace(workspaceId: string): StoredTaskPlan | undefined {
    const placeholders = OPEN_PLAN_STATUSES.map(() => "?").join(",");
    const row = this.db
      .prepare(
        `SELECT plan_json, scope_key FROM task_plans
         WHERE workspace_id=? AND status IN (${placeholders}, 'interrupted')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(workspaceId, ...OPEN_PLAN_STATUSES) as
      | { plan_json: string; scope_key: string | null }
      | undefined;
    if (!row) return undefined;
    return { plan: TaskPlanSchema.parse(JSON.parse(row.plan_json)), scopeKey: row.scope_key };
  }

  /** Most recently updated non-terminal plan owned by a scope key, if any. */
  latestOpenForScope(scopeKey: string): StoredTaskPlan | undefined {
    const placeholders = OPEN_PLAN_STATUSES.map(() => "?").join(",");
    const row = this.db
      .prepare(
        `SELECT plan_json, scope_key FROM task_plans
         WHERE scope_key=? AND status IN (${placeholders}, 'interrupted')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(scopeKey, ...OPEN_PLAN_STATUSES) as
      | { plan_json: string; scope_key: string | null }
      | undefined;
    if (!row) return undefined;
    return { plan: TaskPlanSchema.parse(JSON.parse(row.plan_json)), scopeKey: row.scope_key };
  }
}
