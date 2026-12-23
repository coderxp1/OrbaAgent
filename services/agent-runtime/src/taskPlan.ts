import type { PermissionTier, ToolExecutionResult } from "@orbaagent/shared";
import {
  type TaskPlan,
  TaskPlanSchema,
  type TaskStep,
  type TaskStepStatus,
} from "@orbaagent/shared";
import type { ToolExecutionContext } from "./tools/base.js";
import type { TaskPlanStore } from "./durable/taskPlanStore.js";

export interface CreatePlanParams {
  planId?: string;
  goal: string;
  workspaceId: string;
  scope?: Pick<ToolExecutionContext, "tenantId" | "userId" | "agentRunId" | "conversationId">;
  steps: Array<{
    id: string;
    title: string;
    description?: string;
    dependencies?: string[];
    acceptanceCriteria?: string[];
    status?: TaskStepStatus;
    assignedTool?: string;
    toolArguments?: Record<string, unknown>;
  }>;
  verificationCriteria?: string[];
  maxRetriesPerStep?: number;
}

/** A worker command counts as verification only when it is a check:
 * a test run, a build, a lint or a validation command. Ordinary
 * commands (ls, cat, git push, file writes via shell) are success
 * evidence for step reconciliation, never verification. */
function isCheckCommand(args: Record<string, unknown>): boolean {
  const argv = Array.isArray(args.argv) ? args.argv.map(String).join(" ") : "";
  return /\b(test|tests|lint|typecheck|type-check|validate|validation|verify|build|check|pytest|jest|vitest|mocha|html-validate|tsc|eslint|stylelint)\b/i.test(argv);
}

export class TaskPlanManager {
  private static instance: TaskPlanManager;

  // planId -> TaskPlan
  private plans: Map<string, TaskPlan> = new Map();
  private owners = new Map<string, string>();
  private revisions = new Map<string, number>();
  private evidence = new Map<string, { success: boolean; verified: boolean; revision: number; runId?: string }>();

  private scopeKey(
    context: Pick<ToolExecutionContext, "tenantId" | "userId" | "agentRunId" | "conversationId">,
  ): string {
    // Ownership is scoped to the CONVERSATION, not the run: a run id
    // changes with every message, so run-scoped plans could be seen by
    // the orchestrator (which looks plans up by workspace) but never
    // updated or completed by the tools in a follow-up run — restored
    // plans were unusable ghosts that hijacked later runs (staging,
    // 2026-12-08). The run id remains the fallback for callers that
    // have no conversation.
    return JSON.stringify([context.tenantId, context.userId, context.conversationId ?? context.agentRunId]);
  }

  // Optional durable journal. When attached, every plan mutation is written
  // through to the store and plans can be restored after a process restart.
  // Without a store the manager behaves exactly as the original in-memory
  // implementation.
  private store: TaskPlanStore | undefined;

  public attachStore(store: TaskPlanStore): void {
    this.store = store;
  }

  public detachStore(): void {
    this.store = undefined;
  }

  public hasStore(): boolean {
    return this.store !== undefined;
  }

  private persist(plan: TaskPlan): void {
    if (!this.store) return;
    try {
      this.store.save(plan, this.owners.get(plan.planId) ?? null);
    } catch {
      // Journaling must never break the live run; the in-memory plan remains
      // authoritative for this process.
    }
  }

  private registerRestored(plan: TaskPlan, scopeKey: string | null): TaskPlan {
    if (!this.plans.has(plan.planId)) this.plans.set(plan.planId, plan);
    const registered = this.plans.get(plan.planId)!;
    if (scopeKey) {
      this.owners.set(plan.planId, scopeKey);
      this.activePlans.set(scopeKey, plan.planId);
    }
    this.activePlans.set(registered.workspaceId, plan.planId);
    return registered;
  }

  /**
   * Restore the most recent open plan for a workspace from the durable
   * store (no-op without a store or when the plan is already in memory).
   * Plans orphaned by a previous process come back as `interrupted` with
   * their unknown-outcome steps marked `interrupted`; see TaskPlanStore.
   */
  public restorePersistedPlan(workspaceId: string): TaskPlan | undefined {
    if (!this.store) return undefined;
    const activeId = this.activePlans.get(workspaceId);
    if (activeId && this.plans.has(activeId)) return this.plans.get(activeId);
    const stored = this.store.latestOpenForWorkspace(workspaceId);
    if (!stored) return undefined;
    return this.registerRestored(stored.plan, stored.scopeKey);
  }

  /** Scope-owned variant of restorePersistedPlan. */
  public restorePersistedScopedPlan(
    context: Pick<ToolExecutionContext, "tenantId" | "userId" | "agentRunId" | "conversationId">,
  ): TaskPlan | undefined {
    if (!this.store) return undefined;
    const existing = this.getScopedActivePlan(context);
    if (existing) return existing;
    const stored = this.store.latestOpenForScope(this.scopeKey(context));
    if (!stored) return undefined;
    return this.registerRestored(stored.plan, stored.scopeKey);
  }

  /**
   * Record a terminal cancelled state for a plan (client disconnect or an
   * explicit cancellation). Completed/cancelled plans are left untouched.
   */
  public cancelPlan(planId: string): TaskPlan | undefined {
    const plan = this.plans.get(planId);
    if (!plan) return undefined;
    if (plan.status === "completed" || plan.status === "cancelled") return plan;
    plan.status = "cancelled";
    plan.currentStepId = undefined;
    plan.updatedAt = new Date().toISOString();
    this.persist(plan);
    return plan;
  }

  public recordExecution(
    context: ToolExecutionContext,
    callId: string,
    name: string,
    args: Record<string, unknown>,
    result: ToolExecutionResult,
    risk: PermissionTier,
  ): void {
    if (
      ["task_plan", "task_step", "task_complete", "tools_search", "capabilities_inspect"].includes(
        name,
      )
    )
      return;
    const scope = this.scopeKey(context);
    const meta = result.metadata || {};
    const check =
      (name === "test_runner" &&
        ["run", "run_file", "run_failed"].includes(String(args.action)) &&
        meta.exitCode === 0 &&
        typeof meta.passed === "number" &&
        meta.passed > 0 &&
        meta.failed === 0 &&
        meta.skipped === 0) ||
      (name === "code_quality" &&
        ["lint", "typecheck"].includes(String(args.action)) &&
        args.fix !== true &&
        meta.success === true &&
        meta.errorCount === 0) ||
      (name === "media_image_generate" &&
        (meta.verification as { verified?: boolean } | undefined)?.verified === true) ||
      (name === "media_video_generate" &&
        (meta.verification as { verified?: boolean } | undefined)?.verified === true) ||
      // Tools whose success is itself a runtime verification result:
      // project_publish succeeds only after the server-side deliverable
      // check passes on the actual files; the project asset tools
      // succeed only after the generated bytes are hash-verified and
      // installed under their digest-bound path; the specialist tools
      // succeed only after the delivery contract validates and its
      // assets are verified into project storage. A success from any
      // of them in the CURRENT run is therefore evidence that
      // supports a completion claim about that deliverable (paul,
      // 2026-12-08: extend the current-run evidence rule beyond code
      // tasks to publication, media and specialist operations).
      name === "project_publish" ||
      name === "project_generate_image" ||
      // project_generate_video verifies ONLY when an already-completed
      // HeyGen/Langdock video was installed into the project (the
      // wrapper marks that outcome with verification metadata); a mere
      // submission to Video Studio is not a delivered asset.
      (name === "project_generate_video" &&
        (meta.verification as { verified?: boolean } | undefined)?.verified === true) ||
      name === "project_specialist_build" ||
      name === "project_specialist_photography" ||
      // The project worker reports success only for exit code 0 with
      // no signal and no interruption. A successful worker command is
      // a verified execution outcome ONLY when the command is itself
      // a check (test, build, lint, validation): until 2026-12-07 only
      // the in-process check tools could verify, which made completion
      // unreachable for worker tasks — but counting ANY exit-0 command
      // (ls, cat, git push) as verification let a later conversation
      // turn "complete" new work it never ran on the strength of an
      // earlier turn's tests (staging, 2026-12-08: a fabricated
      // whisper.js completion with an invented commit hash).
      (name === "project_run_command" && isCheckCommand(args));
    const isCheckTool = ["test_runner", "code_quality", "media_image_generate"].includes(name);
    const readonly = ["github_inspect", "ci_action"].includes(name);
    if ((!readonly && risk !== "TIER_0_READ" && !check) || (isCheckTool && !result.success)) {
      this.revisions.set(scope, (this.revisions.get(scope) || 0) + 1);
    }
    this.evidence.set(JSON.stringify([scope, callId]), {
      success: result.success,
      verified: result.success && check,
      revision: this.revisions.get(scope) || 0,
      runId: context.agentRunId,
    });
  }

  /**
   * The most recent successful execution recorded for this run's scope.
   * Models routinely fail to cite the exact tool call ID a step
   * completion demands (the ID lives in protocol metadata, not in the
   * visible result), which used to make plan completion unreachable
   * even when every step's work had verifiably run. Step completion
   * falls back to this record: the evidence stored on the step is
   * still a real, successful call from the same run.
   */
  public latestSuccessfulEvidence(context: ToolExecutionContext): string | undefined {
    const scope = this.scopeKey(context);
    let latest: string | undefined;
    for (const [key, entry] of this.evidence) {
      if (!entry.success) continue;
      try {
        const [entryScope, callId] = JSON.parse(key) as [string, string];
        if (entryScope === scope) latest = callId;
      } catch { /* ignore malformed keys */ }
    }
    return latest;
  }

  /** Latest verified evidence in this run scope that is still current. */
  public latestVerifiedEvidence(context: ToolExecutionContext): string | undefined {
    const scope = this.scopeKey(context);
    let latest: string | undefined;
    for (const [key, entry] of this.evidence) {
      if (!entry.verified) continue;
      try {
        const [entryScope, callId] = JSON.parse(key) as [string, string];
        if (entryScope === scope && this.hasCurrentVerification(context, callId)) latest = callId;
      } catch { /* ignore malformed keys */ }
    }
    return latest;
  }

  public hasExecutionEvidence(context: ToolExecutionContext, callId: string): boolean {
    return this.evidence.get(JSON.stringify([this.scopeKey(context), callId]))?.success === true;
  }

  public hasCurrentVerification(context: ToolExecutionContext, callId: string): boolean {
    const scope = this.scopeKey(context);
    const evidence = this.evidence.get(JSON.stringify([scope, callId]));
    if (evidence?.verified !== true) return false;
    // Verification must come from THIS run: evidence recorded by an
    // earlier turn of the same conversation describes that turn's
    // work, and counting it here let a follow-up request complete on
    // stale proof without doing any of its own work (staging,
    // 2026-12-08). Falls back to scope-only matching only when a run
    // id is unavailable on either side (unit contexts).
    if (evidence.runId && context.agentRunId && evidence.runId !== context.agentRunId) return false;
    return evidence.revision === (this.revisions.get(scope) || 0);
  }

  public getScopedPlan(
    planId: string,
    context: Pick<ToolExecutionContext, "tenantId" | "userId" | "agentRunId" | "conversationId">,
  ): TaskPlan | undefined {
    return this.owners.get(planId) === this.scopeKey(context) ? this.plans.get(planId) : undefined;
  }

  public getScopedActivePlan(
    context: Pick<ToolExecutionContext, "tenantId" | "userId" | "agentRunId" | "conversationId">,
  ): TaskPlan | undefined {
    const key = this.scopeKey(context);
    const id = this.activePlans.get(key);
    if (!id) return undefined;
    const plan = this.getScopedPlan(id, context);
    // A completed or cancelled plan must not resurface as the active
    // plan for a later request in the same conversation: its steps
    // are all satisfied, so a fresh task_complete against it would
    // pass on the old work alone (staging, 2026-12-08).
    if (!plan || plan.status === "completed" || plan.status === "cancelled") {
      this.activePlans.delete(key);
      return undefined;
    }
    return plan;
  }

  /**
   * Reconcile the plan's step checkboxes with the runtime execution
   * record at completion time. The record is the ground truth; the
   * checkboxes are model bookkeeping, and models demonstrably execute
   * every step yet leave a box unticked, then loop re-running the work
   * when completion rejects them (staging, 2026-12-08: a finished
   * GitHub assignment burned its whole budget with
   * canComplete=false, pending="Run tests", verificationOk=true).
   * Rule: walk the steps in order with a cursor over the scope's
   * successful executions; a pending step is auto-completed only by
   * a successful execution recorded after the evidence that satisfied
   * the previous step. A step with no later successful execution —
   * work that was never done — stays pending and keeps blocking, and
   * failed steps always block.
   */
  private reconcileStepsWithEvidence(
    plan: TaskPlan,
    context: ToolExecutionContext,
  ): void {
    const scope = this.scopeKey(context);
    // Evidence values carry no scope/name; both live in the map key.
    const records: { callId: string }[] = [];
    for (const [key, entry] of this.evidence) {
      if (!entry.success) continue;
      try {
        const [entryScope, callId] = JSON.parse(key) as [string, string];
        if (entryScope === scope) records.push({ callId });
      } catch {}
    }
    if (records.length === 0) return;
    let cursor = -1;
    let changed = false;
    for (const step of plan.steps) {
      if (step.status === "completed" && step.resultEvidence) {
        const idx = records.findIndex((r) => r.callId === step.resultEvidence);
        if (idx > cursor) cursor = idx;
        continue;
      }
      // "skipped" is a deliberate model decision to drop a required
      // deliverable, not an unticked box: it blocks like "failed".
      if (step.status === "failed" || step.status === "skipped") continue;
      const next = records.findIndex((r, i) => i > cursor);
      if (next === -1) break;
      cursor = next;
      step.status = "completed";
      step.resultEvidence = records[next].callId;
      step.error = undefined;
      changed = true;
      console.info(
        `[TaskPlan] auto-completed step "${step.title}" from recorded execution ${records[next].callId}`,
      );
    }
    if (changed) {
      plan.updatedAt = new Date().toISOString();
      this.persist(plan);
    }
  }

  public completeVerifiedPlan(
    planId: string,
    context: ToolExecutionContext,
    evidenceId: string,
  ): boolean {
    const plan = this.getScopedPlan(planId, context);
    if (plan) this.reconcileStepsWithEvidence(plan, context);
    const evaluation = plan ? this.evaluatePlanCompletion(planId) : undefined;
    const verificationOk = plan ? this.hasCurrentVerification(context, evidenceId) : false;
    if (!plan || !evaluation?.canComplete || !verificationOk) {
      console.warn(
        `[TaskPlan] completion blocked: plan=${Boolean(plan)} canComplete=${evaluation?.canComplete ?? false} ` +
          `pending=${evaluation?.pendingSteps.map((s) => s.title).join(";") ?? ""} failed=${evaluation?.failedSteps.map((s) => s.title).join(";") ?? ""} ` +
          `verificationOk=${verificationOk} evidenceInScope=${this.evidence.size}`,
      );
      return false;
    }
    if (
      plan.steps.some(
        (step) => !step.resultEvidence || !this.hasExecutionEvidence(context, step.resultEvidence),
      )
    ) {
      console.warn(
        `[TaskPlan] completion blocked: a completed step's evidence does not resolve: ${plan.steps
          .filter((step) => !step.resultEvidence || !this.hasExecutionEvidence(context, step.resultEvidence))
          .map((step) => step.title)
          .join(";")}`,
      );
      return false;
    }
    plan.status = "completed";
    plan.completedAt = new Date().toISOString();
    plan.updatedAt = plan.completedAt;
    plan.currentStepId = undefined;
    this.persist(plan);
    return true;
  }

  // workspaceId -> active planId
  private activePlans: Map<string, string> = new Map();

  public static getInstance(): TaskPlanManager {
    const g = globalThis as unknown as { [key: symbol]: TaskPlanManager | undefined };
    const key = Symbol.for("orba.taskPlanManager");
    if (!g[key]) g[key] = new TaskPlanManager();
    TaskPlanManager.instance = g[key] as TaskPlanManager;
    return g[key] as TaskPlanManager;
  }

  public static resetInstance(): void {
    const g = globalThis as unknown as { [key: symbol]: TaskPlanManager | undefined };
    g[Symbol.for("orba.taskPlanManager")] = new TaskPlanManager();
    TaskPlanManager.instance = g[Symbol.for("orba.taskPlanManager")] as TaskPlanManager;
  }

  /**
   * Creates and registers a new structured task plan.
   */
  public createPlan(params: CreatePlanParams): TaskPlan {
    const planId = params.planId || `plan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();
    if (this.plans.has(planId)) throw new Error("Plan ID already exists");
    if (params.steps.length === 0) throw new Error("A plan requires at least one step");

    // Validate step uniqueness and dependency validity
    const stepIds = new Set<string>();
    for (const s of params.steps) {
      if (stepIds.has(s.id)) {
        throw new Error(`Duplicate step id: ${s.id}`);
      }
      stepIds.add(s.id);
    }

    for (const s of params.steps) {
      if (s.dependencies) {
        for (const dep of s.dependencies) {
          if (!stepIds.has(dep)) {
            throw new Error(`Step ${s.id} depends on unknown step ${dep}`);
          }
          if (dep === s.id) {
            throw new Error(`Step ${s.id} cannot depend on itself`);
          }
        }
      }
    }

    const steps: TaskStep[] = params.steps.map((s) => ({
      id: s.id,
      title: s.title,
      description: s.description,
      dependencies: s.dependencies || [],
      acceptanceCriteria: s.acceptanceCriteria || [],
      status: s.status || "pending",
      assignedTool: s.assignedTool,
      toolArguments: s.toolArguments,
      attempts: 0,
    }));

    const plan: TaskPlan = {
      planId,
      goal: params.goal,
      workspaceId: params.workspaceId,
      status: "in_progress",
      steps,
      currentStepId: steps[0]?.id,
      verificationCriteria: params.verificationCriteria || [],
      maxRetriesPerStep: params.maxRetriesPerStep || 3,
      createdAt: now,
      updatedAt: now,
    };

    // Validate with Zod schema
    const validated = TaskPlanSchema.parse(plan);
    this.plans.set(planId, validated);
    const activeKey = params.scope ? this.scopeKey(params.scope) : params.workspaceId;
    if (params.scope) this.owners.set(planId, activeKey);
    this.activePlans.set(activeKey, planId);
    // Also register under the plan's workspace (the conversation), the
    // key the orchestrator looks plans up by; without it a live plan is
    // invisible to the loop's continuation/completion logic.
    this.activePlans.set(params.workspaceId, planId);
    this.persist(validated);

    return validated;
  }

  public getPlan(planId: string): TaskPlan | undefined {
    return this.plans.get(planId);
  }

  public getActivePlan(workspaceId: string): TaskPlan | undefined {
    const planId = this.activePlans.get(workspaceId);
    if (!planId) return undefined;
    return this.plans.get(planId);
  }

  public setActivePlan(workspaceId: string, planId: string): void {
    if (!this.plans.has(planId)) {
      throw new Error(`Plan ${planId} not found`);
    }
    this.activePlans.set(workspaceId, planId);
  }

  /**
   * Finds the next executable step whose dependencies have all completed.
   */
  public getNextExecutableStep(planId: string): TaskStep | undefined {
    const plan = this.plans.get(planId);
    if (!plan) return undefined;

    const completedIds = new Set(
      plan.steps.filter((s) => s.status === "completed").map((s) => s.id),
    );

    return plan.steps.find((s) => {
      if (s.status !== "pending") return false;
      return s.dependencies.every((dep) => completedIds.has(dep));
    });
  }

  /**
   * Updates an existing step within a plan.
   */
  public updateStep(planId: string, stepId: string, updates: Partial<TaskStep>): TaskStep {
    const plan = this.plans.get(planId);
    if (!plan) {
      throw new Error(`Plan ${planId} not found`);
    }

    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) {
      throw new Error(`Step ${stepId} not found in plan ${planId}`);
    }

    const now = new Date().toISOString();

    if (updates.status !== undefined) {
      step.status = updates.status;
      if (updates.status === "running") {
        step.attempts += 1;
        step.startedAt = now;
        plan.currentStepId = stepId;
      } else if (updates.status === "completed") {
        step.completedAt = now;
      }
    }

    if (updates.title !== undefined) step.title = updates.title;
    if (updates.description !== undefined) step.description = updates.description;
    if (updates.resultEvidence !== undefined) step.resultEvidence = updates.resultEvidence;
    if (updates.error !== undefined) step.error = updates.error;
    if (updates.assignedTool !== undefined) step.assignedTool = updates.assignedTool;
    if (updates.toolArguments !== undefined) step.toolArguments = updates.toolArguments;
    if (updates.acceptanceCriteria !== undefined)
      step.acceptanceCriteria = updates.acceptanceCriteria;

    plan.updatedAt = now;

    // Refresh overall plan status (terminal states recorded explicitly —
    // completed via completeVerifiedPlan, cancelled via cancelPlan — are not
    // recomputed from step state).
    if (plan.status !== "cancelled" && plan.status !== "completed") {
      this.refreshPlanStatus(plan);
    }
    this.persist(plan);

    return step;
  }

  public markStepRunning(planId: string, stepId: string): TaskStep {
    return this.updateStep(planId, stepId, { status: "running" });
  }

  public markStepCompleted(planId: string, stepId: string, evidence?: string): TaskStep {
    return this.updateStep(planId, stepId, {
      status: "completed",
      resultEvidence: evidence,
      error: undefined,
    });
  }

  public markStepFailed(planId: string, stepId: string, error?: string): TaskStep {
    return this.updateStep(planId, stepId, { status: "failed", error });
  }

  /**
   * Verifies whether the plan has satisfied all steps and can be marked complete.
   */
  public evaluatePlanCompletion(planId: string): {
    canComplete: boolean;
    totalSteps: number;
    completedSteps: number;
    pendingSteps: TaskStep[];
    failedSteps: TaskStep[];
  } {
    const plan = this.plans.get(planId);
    if (!plan) {
      return {
        canComplete: false,
        totalSteps: 0,
        completedSteps: 0,
        pendingSteps: [],
        failedSteps: [],
      };
    }

    const pending = plan.steps.filter((s) => s.status !== "completed" && s.status !== "failed");
    const failed = plan.steps.filter((s) => s.status === "failed");
    const completed = plan.steps.filter(
      (s) => s.status === "completed" && Boolean(s.resultEvidence?.trim()),
    );

    const canComplete =
      plan.steps.length > 0 &&
      pending.length === 0 &&
      failed.length === 0 &&
      completed.length === plan.steps.length;

    return {
      canComplete,
      totalSteps: plan.steps.length,
      completedSteps: completed.length,
      pendingSteps: pending,
      failedSteps: failed,
    };
  }

  private refreshPlanStatus(plan: TaskPlan): void {
    const allCompleted = plan.steps.every(
      (s) => s.status === "completed" && Boolean(s.resultEvidence?.trim()),
    );
    const anyFailed = plan.steps.some(
      (s) => s.status === "failed" && s.attempts >= plan.maxRetriesPerStep,
    );

    if (allCompleted) {
      // Step assertions do not establish verified objective completion.
      plan.status = "in_progress";
      plan.currentStepId = undefined;
    } else if (anyFailed) {
      plan.status = "failed";
    } else {
      plan.status = "in_progress";
    }
  }

  /**
   * Serializes a plan to JSON for resumption.
   */
  public serialize(planId: string): string {
    const plan = this.plans.get(planId);
    if (!plan) throw new Error(`Plan ${planId} not found`);
    return JSON.stringify(plan, null, 2);
  }

  /**
   * Deserializes and registers a plan for resuming interrupted work.
   */
  public restorePlan(json: string): TaskPlan {
    const parsed = JSON.parse(json);
    const plan = TaskPlanSchema.parse(parsed);
    this.plans.set(plan.planId, plan);
    this.activePlans.set(plan.workspaceId, plan.planId);
    return plan;
  }
}
