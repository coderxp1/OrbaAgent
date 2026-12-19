import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  accounts: vi.fn(),
  list: vi.fn(),
  toolsFor: vi.fn(),
}));

vi.mock("@/lib/managed-apps", () => ({
  managedApps: () => ({ accounts: mock.accounts }),
  connectedAppTool: () => ({}),
}));
vi.mock("@/lib/mcp-hub/runtime", () => ({
  getWebHubRuntime: () => ({ hub: { list: mock.list, toolsFor: mock.toolsFor } }),
}));

import type { CallerIdentity } from "@orbaagent/shared";
import { chatPluginGrants, parsePluginIds, selectChatPluginGrants } from "./chat-plugins";

const identity = { authenticated: true, tenantId: "tenant", userId: "owner" } as CallerIdentity;
const connection = {
  id: "approved",
  endpoint: "https://mcp.example.com/api",
  enabled: true,
  disconnected: false,
  agents: ["orba-web-chat"],
  scope: "personal",
};

describe("Chat plugin selection", () => {
  beforeEach(() => {
    vi.stubEnv("ORBA_MCP_HUB_ENABLED", "true");
    mock.accounts.mockResolvedValue([{ app: "github", id: "account-123" }]);
    mock.list.mockReturnValue([
      connection,
      { ...connection, id: "expired", disconnected: true },
      { ...connection, id: "ungranted", agents: [] },
    ]);
    mock.toolsFor.mockReturnValue([{ definition: { name: "allowed_tool" } }]);
  });

  it("uses the current account and exposes only selected approved MCP tools", async () => {
    try {
      const grants = await chatPluginGrants(identity, "chat-run");
      expect(mock.accounts).toHaveBeenCalledWith(identity);
      expect(mock.toolsFor).toHaveBeenCalledWith(
        {
          tenantId: "tenant",
          userId: "owner",
          agentId: "orba-web-chat",
          agentRunId: "chat-run",
        },
        "approved",
      );
      const [github] = grants.apps;
      expect(github).toMatchObject({ name: "GitHub", connectionId: "account-123" });
      expect(github.id).not.toContain("account-123");
      expect(selectChatPluginGrants(grants, [github.id])).toEqual({ apps: [github], servers: [] });
      expect(selectChatPluginGrants(grants, ["mcp:approved"])?.servers[0].tools).toHaveLength(1);
      expect(selectChatPluginGrants(grants, ["mcp:expired"])).toBeUndefined();
      expect(selectChatPluginGrants(grants, ["mcp:ungranted"])).toBeUndefined();
      expect(selectChatPluginGrants(grants, [])).toEqual(grants);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("bounds and validates untrusted selection IDs", () => {
    vi.unstubAllEnvs();
    expect(parsePluginIds(undefined)).toEqual([]);
    expect(parsePluginIds(["mcp:approved", "mcp:approved"])).toEqual(["mcp:approved"]);
    expect(parsePluginIds(["mcp:../other"])).toBeUndefined();
    expect(parsePluginIds([{ id: "mcp:approved" }])).toBeUndefined();
    expect(parsePluginIds(Array.from({ length: 13 }, () => "mcp:a"))).toBeUndefined();
  });
});
