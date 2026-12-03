import { describe, expect, it } from "vitest";
import { privateWorkspaceTools } from "./private-workspace";

const identity = { authenticated: true, tenantId: "tenant-a", userId: "user-a" } as const;
const env = {
  ORBA_PRIVATE_WORKSPACE_ROOT: "/data/private-workspace",
  ORBA_PRIVATE_WORKSPACE_TENANT: "tenant-a",
  ORBA_PRIVATE_WORKSPACE_USER: "user-a",
};

describe("private workspace grant", () => {
  it("only exposes limited tools to the configured authenticated tenant and user", () => {
    const tools = privateWorkspaceTools(identity, env, "linux");
    expect(tools.map((tool) => tool.definition.name)).toEqual([
      "private_workspace_read_text",
      "private_workspace_create_text",
    ]);
    expect(privateWorkspaceTools({ ...identity, authenticated: false }, env, "linux")).toEqual([]);
    expect(privateWorkspaceTools({ ...identity, tenantId: "tenant-b" }, env, "linux")).toEqual([]);
    expect(privateWorkspaceTools({ ...identity, userId: "user-b" }, env, "linux")).toEqual([]);
    expect(privateWorkspaceTools(identity, {}, "linux")).toEqual([]);
    expect(privateWorkspaceTools(identity, env, "win32")).toEqual([]);
  });

  it("denies mismatched dispatcher identity before filesystem access", async () => {
    const [, create] = privateWorkspaceTools(identity, env, "linux");
    expect(await create.execute(
      { filename: "hello.txt", content: "private", _toolCallId: "call-1" },
      { ...identity, userId: "user-b", workspaceDir: "/outside", agentRunId: "run-1" },
    )).toMatchObject({ success: false, toolCallId: "call-1", error: "Private workspace access denied." });
  });
});
