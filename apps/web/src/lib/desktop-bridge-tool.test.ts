import type { CallerIdentity } from "@orbaagent/shared";
import { describe, expect, it, vi } from "vitest";
import type { CreateBridgeTaskInput, CreateBridgeTaskResult } from "./desktop-bridge";
import type { BridgeTaskRecord } from "./desktop-bridge-store";
import { desktopBridgeTool } from "./desktop-bridge-tool";

/**
 * The `desktop_bridge` run-path tool (landing wiring for core
 * engine slice 5): creation goes through the router-decided
 * createDesktopBridgeTask, and the tool reports creation
 * outcomes verbatim — a created task is queued for the
 * device, never reported as performed; a refusal creates
 * nothing and is reported as the refusal it is.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" } as CallerIdentity;
const toolContext = { conversationId: "conv-1", runId: "run-1", profile: "max" };
const execContext = {
  workspaceDir: "/tmp",
  tenantId: "tenant-a",
  userId: "user-a",
  agentRunId: "run-1",
  conversationId: "conv-1",
};

function taskRecord(overrides: Partial<BridgeTaskRecord> = {}): BridgeTaskRecord {
  return {
    taskId: "task-1",
    tenantId: "tenant-a",
    userId: "user-a",
    conversationId: "conv-1",
    runId: "run-1",
    deviceId: "device-1",
    profile: "max",
    summary: "Look at the downloads folder",
    steps: [{ verb: "fs.list", args: { path: "Downloads" } }],
    stepScopes: ["fs:Downloads:read"],
    grantScope: ["fs:Downloads:read"],
    routeDecisionId: "decision-1",
    summaryHash: "hash",
    idempotencyKey: null,
    status: "pending",
    currentStep: -1,
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 2,
    finishedAt: null,
    ...overrides,
  } as BridgeTaskRecord;
}

const args = {
  summary: "Look at the downloads folder",
  steps: [{ verb: "fs.list", args: { path: "Downloads" } }],
};

describe("desktop_bridge tool", () => {
  it("creates through the router-decided service and reports the task as queued, not performed", async () => {
    const seen: CreateBridgeTaskInput[] = [];
    const createTask = vi.fn(
      async (input: CreateBridgeTaskInput): Promise<CreateBridgeTaskResult> => {
        seen.push(input);
        return {
          created: true,
          duplicate: false,
          task: taskRecord(),
          taskToken: "dbt_test",
        };
      },
    );
    const tool = desktopBridgeTool(identity, toolContext, { createTask });
    expect(tool.definition.name).toBe("desktop_bridge");
    const result = await tool.execute({ _toolCallId: "c1", ...args }, { ...execContext });
    expect(result.success).toBe(true);
    const payload = JSON.parse(result.output);
    expect(payload.status).toBe("created");
    expect(payload.taskId).toBe("task-1");
    expect(payload.note).toContain("have not happened yet");
    // The run's identity and context reached the service.
    expect(seen).toHaveLength(1);
    expect(seen[0].identity).toEqual({ tenantId: "tenant-a", userId: "user-a" });
    expect(seen[0].conversationId).toBe("conv-1");
    expect(seen[0].runId).toBe("run-1");
    expect(seen[0].profile).toBe("max");
    expect(seen[0].steps).toEqual([{ verb: "fs.list", args: { path: "Downloads" } }]);
  });

  it("an idempotent retry reports the existing task instead of a second creation", async () => {
    const seen: CreateBridgeTaskInput[] = [];
    const createTask = vi.fn(
      async (input: CreateBridgeTaskInput): Promise<CreateBridgeTaskResult> => {
        seen.push(input);
        return {
          created: true,
          duplicate: true,
          task: taskRecord(),
          taskToken: null,
        };
      },
    );
    const tool = desktopBridgeTool(identity, toolContext, { createTask });
    const result = await tool.execute(
      { _toolCallId: "c2", ...args, idempotencyKey: "key-1" },
      { ...execContext },
    );
    expect(result.success).toBe(true);
    expect(JSON.parse(result.output).status).toBe("already_created");
    expect(seen[0]?.idempotencyKey).toBe("key-1");
  });

  it("a router refusal creates nothing and is reported verbatim", async () => {
    const createTask = vi.fn(
      async (_input: CreateBridgeTaskInput): Promise<CreateBridgeTaskResult> => ({
        created: false,
        outcome: "denied",
        reason: "the operation was denied",
        decisionId: "decision-9",
      }),
    );
    const tool = desktopBridgeTool(identity, toolContext, { createTask });
    const result = await tool.execute({ _toolCallId: "c3", ...args }, { ...execContext });
    expect(result.success).toBe(false);
    expect(result.output).toContain("denied");
    expect(result.output).toContain("the operation was denied");
    expect(result.output).not.toContain("task-1");
  });

  it("invalid steps fail before the service is called", async () => {
    const createTask = vi.fn(
      async (): Promise<CreateBridgeTaskResult> => ({
        created: false,
        outcome: "invalid",
        reason: "unreachable in this test",
      }),
    );
    const tool = desktopBridgeTool(identity, toolContext, { createTask });
    for (const bad of [[], [{ args: {} }], [{ verb: 42 }], "nope"]) {
      const result = await tool.execute(
        { _toolCallId: "c4", summary: "x", steps: bad },
        { ...execContext },
      );
      expect(result.success).toBe(false);
    }
    expect(createTask).not.toHaveBeenCalled();
  });

  it("an identity mismatch and read-only mode fail before the service is called", async () => {
    const createTask = vi.fn(
      async (): Promise<CreateBridgeTaskResult> => ({
        created: false,
        outcome: "invalid",
        reason: "unreachable in this test",
      }),
    );
    const tool = desktopBridgeTool(identity, toolContext, { createTask });
    const foreign = await tool.execute(
      { _toolCallId: "c5", ...args },
      { ...execContext, userId: "user-b" },
    );
    expect(foreign.success).toBe(false);
    const readOnly = await tool.execute(
      { _toolCallId: "c6", ...args },
      { ...execContext, readOnly: true },
    );
    expect(readOnly.success).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
  });
});
