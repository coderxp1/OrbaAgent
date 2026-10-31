import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubOAuth, HubStore, HubVault, McpHub } from "@orbaagent/agent-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ identity: vi.fn(), authorize: vi.fn(), runtime: vi.fn() }));
vi.mock("@/lib/auth/guard", () => ({
  resolveRequestIdentity: mock.identity,
  authorize: mock.authorize,
}));
vi.mock("@/lib/mcp-hub/runtime", () => ({ getWebHubRuntime: mock.runtime }));
import { GET, POST } from "./route";
const endpoint = "https://mcp.example.com/mcp";
let store: HubStore;
let dir: string;
let hub: McpHub;
function request(body: unknown) {
  return new Request("https://orba.example.com/api/integrations/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  dir = mkdtempSync(join(tmpdir(), "orba-hub-route-"));
  store = new HubStore(join(dir, "hub.sqlite"), randomBytes(32));
  const vault = new HubVault(store);
  hub = new McpHub(store, vault, [endpoint], () => ({
    connect: async () => {},
    disconnect: async () => {},
    listTools: async () => [{ name: "echo", inputSchema: { type: "object" } }],
    callTool: async () => ({ content: [] }),
  }));
  mock.identity.mockResolvedValue({
    identity: { authenticated: true, tenantId: "tenant-a", userId: "alice", source: "session" },
    mode: "required",
  });
  mock.authorize.mockReturnValue(null);
  mock.runtime.mockReturnValue({
    hub,
    oauth: new HubOAuth(store, vault, [], []),
    oauthConfigIds: [],
    principal: (tenantId: string, userId: string) => ({ tenantId, userId, administrator: false }),
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
describe("authenticated MCP management API", () => {
  it("denies anonymous access even when deployment auth is optional", async () => {
    mock.identity.mockResolvedValue({ identity: { authenticated: false }, mode: "optional" });
    expect((await GET(new Request("https://orba.example.com/api/integrations/mcp"))).status).toBe(
      401,
    );
    expect(mock.runtime).not.toHaveBeenCalled();
  });
  it("retains existing CSRF guard and performs no work when denied", async () => {
    mock.authorize.mockReturnValue(Response.json({ code: "FORBIDDEN" }, { status: 403 }));
    expect((await POST(request({ operation: "create" }))).status).toBe(403);
    expect(mock.runtime).not.toHaveBeenCalled();
  });
  it("derives tenant, user and admin role from trusted identity only", async () => {
    const response = await POST(
      request({
        operation: "create",
        endpoint,
        scope: "personal",
        agents: ["orba-web-chat"],
        tenantId: "tenant-b",
        ownerId: "bob",
        administrator: true,
      }),
    );
    expect(response.status).toBe(201);
    const connections = hub.list({ tenantId: "tenant-a", userId: "alice" });
    expect(connections).toHaveLength(1);
    expect(connections[0].ownerId).toBe("alice");
    expect(hub.list({ tenantId: "tenant-b", userId: "bob" })).toEqual([]);
  });
  it("does not let a body grant organizational administrator privileges", async () => {
    const response = await POST(
      request({
        operation: "create",
        endpoint,
        scope: "organization",
        agents: [],
        users: [],
        administrator: true,
      }),
    );
    expect(response.status).toBe(403);
  });
  it("discovers real fixture metadata but requires administrator approval", async () => {
    const response = await POST(
      request({ operation: "create", endpoint, scope: "personal", agents: ["orba-web-chat"] }),
    );
    const { connectionId } = await response.json();
    const discovery = await POST(request({ operation: "discover", connectionId }));
    const { tools } = await discovery.json();
    expect(tools[0].name).toBe("echo");
    const approval = await POST(
      request({
        operation: "approve",
        connectionId,
        tool: "echo",
        digest: tools[0].digest,
        cost: "non-billable",
        administrator: true,
      }),
    );
    expect(approval.status).toBe(403);
    const view = await GET(new Request("https://orba.example.com/api/integrations/mcp"));
    const data = await view.json();
    expect(data.administrator).toBe(false);
    expect(data.connections[0]).not.toHaveProperty("credentialRef");
    expect(view.headers.get("Cache-Control")).toBe("no-store");
  });
  it("rejects unapproved endpoints and oversized bodies", async () => {
    expect(
      (
        await POST(
          request({
            operation: "create",
            endpoint: "https://unapproved.example.com/mcp",
            scope: "personal",
          }),
        )
      ).status,
    ).toBe(409);
    expect((await POST(request({ operation: "create", padding: "a".repeat(70000) }))).status).toBe(
      400,
    );
  });
  it("never exposes configuration errors or filesystem details", async () => {
    mock.runtime.mockImplementation(() => {
      throw new Error("private-key-content /private/secret-file");
    });
    const response = await GET(new Request("https://orba.example.com/api/integrations/mcp"));
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"code":"MCP_HUB_UNAVAILABLE"}');
  });
  it("has no direct invoke endpoint that bypasses ToolRouter", async () => {
    const response = await POST(
      request({ operation: "create", endpoint, scope: "personal", agents: ["orba-web-chat"] }),
    );
    const { connectionId } = await response.json();
    expect((await POST(request({ operation: "invoke", connectionId, tool: "echo" }))).status).toBe(
      400,
    );
  });
});
