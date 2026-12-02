import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { McpStdioClient } from "../transport.js";
import { HEYGEN_HUB_ENDPOINT, createHeyGenHubClient } from "./heygen.js";
import { type HubConnection, McpHub, toolDigest } from "./hub.js";
import { HubStore, HubVault } from "./store.js";
const p = { tenantId: "t", userId: "u", administrator: true };
const binding = { ...p, agentId: "a", agentRunId: "run" };
const config = { ...p, agentId: "a", command: "/usr/bin/fixed-operator-launcher" };
const c: HubConnection = {
  id: "c",
  tenantId: "t",
  ownerId: "u",
  scope: "personal",
  endpoint: HEYGEN_HUB_ENDPOINT,
  users: [],
  agents: ["a"],
  enabled: true,
  disconnected: false,
  tools: [],
  approvals: {},
};
const schema = { type: "object", properties: {}, additionalProperties: false };
const fixture = () => ({
  connect: vi.fn(async () => {}),
  disconnect: vi.fn(async () => {}),
  listTools: vi.fn(async () => [{ name: "heygen_account_get", inputSchema: schema }]),
  callTool: vi.fn(async () => ({
    content: [{ type: "text", text: "ok" }],
    structuredContent: { authenticated: true },
  })),
});
it("is disabled by default", () =>
  expect(() => createHeyGenHubClient(c, config)).toThrow("HEYGEN_MCP_DISABLED"));
it.each([
  { tenantId: "other" },
  { ownerId: "other" },
  { agents: ["b"] },
  { scope: "organization" },
  { credentialRef: "key" },
  { endpoint: "https://other.example" },
])("denies changed scope %j", (patch) =>
  expect(() => createHeyGenHubClient({ ...c, ...patch } as HubConnection, config, true)).toThrow(
    "HEYGEN_CONNECTION_SCOPE_DENIED",
  ),
);
it("uses fixed non-shell launcher without credential environment", async () => {
  const f = fixture();
  const factory = vi.fn(() => f as unknown as McpStdioClient);
  const client = createHeyGenHubClient(c, config, true, factory);
  await client.listTools();
  await client.listTools();
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(factory.mock.calls[0]?.length).toBe(1);
  const actual = (factory.mock.calls as unknown as Array<Array<Record<string, unknown>>>)[0][0];
  expect(actual.shell).toBe(false);
  expect(actual.requestTimeoutMs).toBe(100000);
  expect(actual.env).toBeUndefined();
  expect(await client.callTool("heygen_account_get", {})).toHaveProperty(
    "structuredContent.authenticated",
    true,
  );
  await expect(client.callTool("heygen_video_generate", { approved: true })).rejects.toThrow(
    "HEYGEN_PROJECTS_APPROVAL_BINDING_REQUIRED",
  );
  expect(f.callTool).toHaveBeenCalledTimes(1);
  await client.disconnect();
  expect(f.disconnect).toHaveBeenCalledTimes(1);
});
it("runs discovery, approval, native wrapper and history through existing Hub", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-hub-"));
  const store = new HubStore(join(dir, "hub.sqlite"), randomBytes(32));
  const f = fixture();
  try {
    const hub = new McpHub(store, new HubVault(store), [HEYGEN_HUB_ENDPOINT], (connection) =>
      createHeyGenHubClient(connection, config, true, () => f as unknown as McpStdioClient),
    );
    const id = hub.create(p, {
      endpoint: HEYGEN_HUB_ENDPOINT,
      scope: "personal",
      users: [],
      agents: ["a"],
    });
    const [tool] = await hub.discover(p, id);
    hub.approve(p, id, tool.name, toolDigest(tool), "non-billable");
    const [wrapper] = hub.toolsForAgent(binding);
    const result = await wrapper.execute({ _toolCallId: "one" }, { ...binding, workspaceDir: dir });
    expect(result.success).toBe(true);
    expect(result.metadata).toHaveProperty("mcpResult.structuredContent.authenticated", true);
    expect(hub.history(p, id)[0].status).toBe("succeeded");
    await expect(hub.invoke({ ...binding, userId: "foreign" }, id, tool.name, {})).rejects.toThrow(
      "CONNECTION_ACCESS_DENIED",
    );
    hub.setGrants(p, id, [], ["other-agent"]);
    await expect(
      hub.invoke({ ...binding, agentId: "other-agent" }, id, tool.name, {}),
    ).rejects.toThrow("HEYGEN_CONNECTION_SCOPE_DENIED");
    await hub.setState(p, id, "disabled");
    expect(hub.toolsForAgent(binding)).toEqual([]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("preserves existing stdio timeout and validates overrides", () => {
  expect(
    new McpStdioClient({ name: "x", command: "/bin/false" }).config.requestTimeoutMs,
  ).toBeUndefined();
  expect(
    () =>
      new McpStdioClient({
        name: "x",
        command: "/bin/false",
        requestTimeoutMs: Number.POSITIVE_INFINITY,
      }),
  ).toThrow("INVALID_MCP_TIMEOUT");
});
