import { entitlementsForPlan } from "@orbaagent/shared";
import { describe, expect, it } from "vitest";
import { ToolRegistry } from "./registry.js";
import { ToolRouter } from "./router.js";

const ctx = (plan?: "free" | "pro") => ({
  workspaceDir: "/tmp",
  tenantId: "t",
  userId: "u",
  agentRunId: "r",
  entitlements: plan ? entitlementsForPlan(plan) : undefined,
});

describe("tool router entitlement gate", () => {
  it("rejects media tools for a Free account before the tool runs", async () => {
    const registry = new ToolRegistry();
    const router = new ToolRouter({ registry });
    const { result } = await router.routeAndExecute(
      "c1",
      "media_video_generate",
      { prompt: "x" },
      ctx("free"),
    );
    expect(result.success).toBe(false);
    expect(result.metadata?.status).toBe("ENTITLEMENT_REQUIRED");
    expect(result.metadata?.feature).toBe("media.video.generate");
  });
  it("does not gate non-media tools or credential-only callers", async () => {
    const registry = new ToolRegistry();
    const router = new ToolRouter({ registry });
    const free = await router.routeAndExecute("c2", "definitely_not_a_tool", {}, ctx("free"));
    expect(free.result.error).toContain("not registered");
    const legacy = await router.routeAndExecute("c3", "media_video_generate", {}, ctx(undefined));
    expect(legacy.result.metadata?.status).not.toBe("ENTITLEMENT_REQUIRED");
  });
});
