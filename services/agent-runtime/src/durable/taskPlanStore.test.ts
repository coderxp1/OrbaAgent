import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskPlanManager } from "../taskPlan.js";
import { TaskPlanStore } from "./taskPlanStore.js";

describe("TaskPlanStore durable plans", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "orba-plan-store-"));
    file = path.join(dir, "plans.sqlite");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("restores a plan after a simulated restart with evidence intact and the unknown-outcome step interrupted", () => {
    const scope = { tenantId: "t1", userId: "u1", agentRunId: "r1" };
    let store = TaskPlanStore.open(file, { serverInstance: "first" });
    const first = new TaskPlanManager();
    first.attachStore(store);
    const plan = first.createPlan({
      goal: "Ship the thing",
      workspaceId: "ws-1",
      scope,
      steps: [
        { id: "s1", title: "Do the work" },
        { id: "s2", title: "Verify the work" },
      ],
    });
    first.markStepRunning(plan.planId, "s1");
    first.markStepCompleted(plan.planId, "s2", "evidence-call-1");
    store.close();

    // Simulated restart: a new process instance opens the same journal.
    store = TaskPlanStore.open(file, { serverInstance: "second" });
    const second = new TaskPlanManager();
    second.attachStore(store);
    const restored = second.restorePersistedPlan("ws-1");

    expect(restored).toBeDefined();
    expect(restored!.planId).toBe(plan.planId);
    expect(restored!.status).toBe("interrupted");
    const s1 = restored!.steps.find((s) => s.id === "s1");
    const s2 = restored!.steps.find((s) => s.id === "s2");
    // The step that was running when the process stopped has an unknown
    // outcome: interrupted, never silently re-executed.
    expect(s1?.status).toBe("interrupted");
    expect(s1?.error).toContain("Interrupted");
    // The completed step keeps its verification evidence.
    expect(s2?.status).toBe("completed");
    expect(s2?.resultEvidence).toBe("evidence-call-1");
    // The interruption is itself durable in the journal.
    expect(store.get(plan.planId)?.plan.status).toBe("interrupted");
    // And the interrupted step is not offered as executable again.
    expect(second.getNextExecutableStep(plan.planId)?.id).not.toBe("s1");
    store.close();
  });

  it("records a terminal cancelled state durably", () => {
    let store = TaskPlanStore.open(file, { serverInstance: "first" });
    const manager = new TaskPlanManager();
    manager.attachStore(store);
    const plan = manager.createPlan({
      goal: "Will be cancelled",
      workspaceId: "ws-2",
      steps: [{ id: "s1", title: "Only step" }],
    });
    manager.cancelPlan(plan.planId);
    expect(store.get(plan.planId)?.plan.status).toBe("cancelled");
    store.close();

    // A cancelled plan is terminal: a later restart does not rewrite it.
    store = TaskPlanStore.open(file, { serverInstance: "second" });
    expect(store.get(plan.planId)?.plan.status).toBe("cancelled");
    store.close();
  });

  it("does not restore plans without a store attached", () => {
    const manager = new TaskPlanManager();
    expect(manager.restorePersistedPlan("ws-1")).toBeUndefined();
  });
});
