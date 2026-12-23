import { beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionEngine } from "./permissions.js";
import { ToolRegistry } from "./registry.js";
import { ToolRouter } from "./router.js";
import type { ITool, ToolExecutionContext } from "./tools/base.js";

const context: ToolExecutionContext = {
  tenantId: "m0",
  userId: "u1",
  agentRunId: "run",
  workspaceDir: "/tmp/m0-fixture",
  isPreApproved: true,
};
function fixture() {
  const tool: ITool = {
    definition: {
      name: "fixture_read",
      description: "Fixture",
      parameters: {
        type: "object",
        properties: { id: { type: "string", minLength: 1 } },
        required: ["id"],
        additionalProperties: false,
      },
    },
    metadata: {
      name: "fixture_read",
      description: "Fixture",
      category: "system",
      provider: "native",
      riskTier: "TIER_0_READ",
      keywords: [],
      parameters: {},
    },
    execute: vi.fn(async (args) => ({
      toolCallId: String(args._toolCallId),
      name: "fixture_read",
      success: true,
      output: "actual fixture result",
    })),
  };
  const registry = new ToolRegistry();
  registry.registerTool(tool);
  const permissions = new PermissionEngine();
  return {
    tool,
    registry,
    permissions,
    router: new ToolRouter({ registry, permissionEngine: permissions }),
  };
}

describe("M0 dispatch safety", () => {
  it("cannot discover, activate or dispatch excluded HTTP capabilities", async () => {
    const registry = new ToolRegistry({
      allowedToolNames: ["artifact_list", "media_image_generate"],
    });
    registry.activateTools(["execute_shell"]);
    expect(registry.getAllToolDefinitions().some((t) => t.name === "execute_shell")).toBe(false);
    expect(registry.getActiveToolNames()).not.toContain("execute_shell");
    expect(
      (
        await registry.executeToolCall(
          "denied",
          "execute_shell",
          { command: "echo forbidden" },
          context,
        )
      ).success,
    ).toBe(false);
  });

  it("rejects asynchronous schema bypasses", async () => {
    const { tool, router } = fixture();
    tool.definition.parameters.$async = true;
    const res = await router.routeAndExecute("call", "fixture_read", { id: "x" }, context);
    expect(res.result.success).toBe(false);
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { id: 42 },
    { id: "" },
    { id: "x", _toolCallId: "forged" },
  ])("rejects invalid arguments before execution: %j", async (args) => {
    const { tool, router } = fixture();
    const res = await router.routeAndExecute("call", "fixture_read", args, context);
    expect(res.result.success).toBe(false);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(res.auditEvent?.success).toBe(false);
  });
  it("strips undeclared properties and executes with declared ones only", async () => {
    // Models decorate calls with harmless extras; the tool receives
    // only its declared properties (staging, 2026-12-07).
    const { tool, router } = fixture();
    const res = await router.routeAndExecute("call", "fixture_read", { id: "x", extra: true }, context);
    expect(res.result.success).toBe(true);
    expect(tool.execute).toHaveBeenCalled();
    const executedArgs = (tool.execute as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as Record<string, unknown>;
    expect(executedArgs.id).toBe("x");
    expect(executedArgs.extra).toBeUndefined();
  });

  it("denies missing metadata", async () => {
    const { tool, router } = fixture();
    Reflect.deleteProperty(tool, "metadata");
    expect(
      (await router.routeAndExecute("call", "fixture_read", { id: "x" }, context)).result.success,
    ).toBe(false);
    expect(tool.execute).not.toHaveBeenCalled();
  });
  it.each(["TIER_0_READ", "TIER_3_EXTERNAL", "TIER_4_DESTRUCTIVE"] as const)(
    "ignores boolean approval bypass for %s",
    async (riskTier) => {
      const { tool, router } = fixture();
      Object.assign(tool.metadata!, { riskTier, requiresApproval: true });
      const res = await router.routeAndExecute("call", "fixture_read", { id: "x" }, context);
      expect(res.result.success).toBe(false);
      expect(res.result.error).toContain("APPROVAL_UNAVAILABLE");
      expect(tool.execute).not.toHaveBeenCalled();
    },
  );
  it("does not provide a bypass through the registry", async () => {
    const { tool, registry } = fixture();
    expect((await registry.executeToolCall("call", "fixture_read", {}, context)).success).toBe(
      false,
    );
    expect(tool.execute).not.toHaveBeenCalled();
  });
  it("records the actual outcome, not permission as success", async () => {
    const { tool, router, permissions } = fixture();
    vi.mocked(tool.execute).mockResolvedValue({
      toolCallId: "call",
      name: "fixture_read",
      success: false,
      output: "",
      error: "fixture failure",
    });
    const res = await router.routeAndExecute("call", "fixture_read", { id: "x" }, context);
    expect(res.auditEvent?.approved).toBe(true);
    expect(res.auditEvent?.success).toBe(false);
    expect(permissions.getAuditLog().at(-1)?.success).toBe(false);
  });
  it("records thrown failures without success", async () => {
    const { tool, router } = fixture();
    vi.mocked(tool.execute).mockRejectedValue(new Error("failed"));
    expect(
      (await router.routeAndExecute("call", "fixture_read", { id: "x" }, context)).auditEvent
        ?.success,
    ).toBe(false);
  });
  it("rejects explicit simulated success", async () => {
    const { tool, router } = fixture();
    vi.mocked(tool.execute).mockResolvedValue({
      toolCallId: "call",
      name: "fixture_read",
      success: true,
      output: "fake",
      metadata: { simulated: true },
    });
    expect(
      (await router.routeAndExecute("call", "fixture_read", { id: "x" }, context)).result.success,
    ).toBe(false);
  });
  it("continues to execute permitted valid reads", async () => {
    const { router } = fixture();
    const res = await router.routeAndExecute("call", "fixture_read", { id: "x" }, context);
    expect(res.result.success).toBe(true);
    expect(res.auditEvent?.success).toBe(true);
  });
  it("does not mark authorization alone as success", () => {
    const result = new PermissionEngine().evaluate({
      toolName: "read",
      riskTier: "TIER_0_READ",
      args: {},
      context,
    });
    expect(result.allowed).toBe(true);
    expect(result.auditEvent.success).toBeUndefined();
  });
});
