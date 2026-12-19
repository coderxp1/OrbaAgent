import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TaskPlanManager, TaskPlanStore, ToolRegistry } from "@orbaagent/agent-runtime";
import { ModelGateway } from "@orbaagent/model-gateway";
import type { ChatCompletionRequest, NormalizedEvent } from "@orbaagent/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentOrchestrator } from "./orchestrator.js";

describe("AgentOrchestrator cancellation", () => {
  let dir: string;
  let planFile: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "orba-cancel-test-"));
    planFile = path.join(dir, "plans.sqlite");
    TaskPlanManager.resetInstance();
  });

  afterEach(async () => {
    TaskPlanManager.resetInstance();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("stops before the next dispatch and records a terminal cancelled state on the durable plan", async () => {
    const planStore = TaskPlanStore.open(planFile, { serverInstance: "cancel-test" });
    const gateway = new ModelGateway();
    let turn = 0;
    vi.spyOn(gateway, "streamChat").mockImplementation(async function* (req) {
      turn++;
      const traceId = req.trace.traceId;
      if (turn === 1) {
        yield {
          type: "tool_call_start",
          traceId,
          toolCall: {
            id: "call_plan_1",
            name: "task_plan",
            arguments: {
              goal: "Fix the failing test in the workspace",
              steps: [
                { id: "step-1", title: "Inspect the failure", dependencies: [] },
                { id: "step-2", title: "Repair and verify", dependencies: ["step-1"] },
              ],
            },
          },
        };
      } else {
        // Would dispatch more work; cancellation must prevent reaching here.
        yield {
          type: "tool_call_start",
          traceId,
          toolCall: {
            id: "call_step_1",
            name: "task_step",
            arguments: { step_id: "step-1", status: "running" },
          },
        };
      }
    });

    const controller = new AbortController();
    const orchestrator = new AgentOrchestrator({
      registry: new ToolRegistry(),
      gateway,
      workspacePath: dir,
      autoApprove: true,
      signal: controller.signal,
      planStore,
    });
    const request: ChatCompletionRequest = {
      modelId: "auto",
      messages: [{ role: "user", content: "Fix the failing test in the workspace and verify it" }],
      stream: true,
      trace: {
        traceId: "trace_cancel",
        tenantId: "tenant_cancel",
        userId: "user_cancel",
        conversationId: "conv_cancel",
        agentRunId: "run_cancel",
      },
    };

    const events: NormalizedEvent[] = [];
    for await (const event of orchestrator.executeAgentLoop(request)) {
      events.push(event);
      // The client goes away as soon as the plan has been created.
      if (event.type === "tool_call_result" && event.toolResult?.name === "task_plan") {
        controller.abort();
      }
    }

    // The loop stopped promptly: the model was never asked for a second
    // turn and no further tool was dispatched.
    expect(turn).toBe(1);
    expect(
      events.some((e) => e.type === "tool_call_start" && e.toolCall?.name === "task_step"),
    ).toBe(false);
    expect(
      events.some(
        (e) => e.type === "agent_activity" && e.activity?.status === "cancelled",
      ),
    ).toBe(true);

    // The durable plan record carries the terminal cancelled state.
    const planEvent = events.find((e) => e.type === "task_plan_updated");
    const planId = planEvent?.taskPlan?.planId;
    expect(planId).toBeDefined();
    expect(planStore.get(planId!)?.plan.status).toBe("cancelled");
    planStore.close();
  });
});
