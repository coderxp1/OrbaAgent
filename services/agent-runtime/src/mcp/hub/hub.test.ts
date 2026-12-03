import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "../../registry.js";
import {
  type HttpPost,
  type HttpReply,
  HubError,
  type RemoteTool,
  StreamableMcpClient,
  publicIPv4,
  validateEndpoint,
} from "./http.js";
import { McpHub, toolDigest } from "./hub.js";
import { HubOAuth, type HubOAuthConfig } from "./oauth.js";
import { HubStore, HubVault } from "./store.js";

const endpoint = "https://mcp.example.com/mcp";
const principal = { tenantId: "tenant-a", userId: "alice", administrator: true };
const binding = { ...principal, agentId: "agent-a", agentRunId: "run-a" };
const keyValue = "fixture-secret-not-a-real-key-12345";
const resources: Array<{ store: HubStore; dir: string }> = [];
afterEach(() => {
  for (const { store, dir } of resources.splice(0)) {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "orba-hub-test-"));
  const key = randomBytes(32);
  const path = join(dir, "hub.sqlite");
  const store = new HubStore(path, key);
  resources.push({ store, dir });
  const vault = new HubVault(store);
  vault.put(principal.tenantId, "fixture-key", {
    ownerId: principal.userId,
    kind: "api-key",
    header: "X-Api-Key",
    secret: keyValue,
    audiences: [endpoint],
  });
  let tools: RemoteTool[] = [
    {
      name: "echo",
      description: "Fixture echo",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  ];
  let failCall = false;
  const calls: string[] = [];
  const post: HttpPost = vi.fn<HttpPost>(async (_url, headers, raw): Promise<HttpReply> => {
    expect(headers["X-Api-Key"]).toBe(keyValue);
    const req = JSON.parse(raw);
    calls.push(req.method);
    if (req.method === "notifications/initialized") return { status: 202, headers: {}, body: null };
    if (req.method === "tools/call" && failCall) throw new Error(`remote failure ${keyValue}`);
    const result =
      req.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
        : req.method === "tools/list"
          ? { tools }
          : {
              content: [{ type: "text", text: req.params.arguments.text }],
              structuredContent: { echo: req.params.arguments.text, secretEcho: keyValue },
            };
    return {
      status: 200,
      headers: { "mcp-session-id": "session-fixture" },
      body: { jsonrpc: "2.0", id: req.id, result },
    };
  });
  const hub = new McpHub(
    store,
    vault,
    [endpoint],
    (c) =>
      new StreamableMcpClient(c.endpoint, post, async () =>
        vault.headers(c.tenantId, c.credentialRef!, c.endpoint),
      ),
  );
  const id = hub.create(principal, {
    endpoint,
    credentialRef: "fixture-key",
    scope: "personal",
    users: [],
    agents: [binding.agentId],
  });
  const approve = async (cost: "non-billable" | "requires-approval" = "non-billable") => {
    const [tool] = await hub.discover(principal, id);
    hub.approve(principal, id, tool.name, toolDigest(tool), cost);
  };
  return {
    store,
    vault,
    path,
    key,
    hub,
    id,
    post,
    calls,
    approve,
    setTools: (v: RemoteTool[]) => {
      tools = v;
    },
    fail: () => {
      failCall = true;
    },
  };
}
describe("MCP Hub security and execution", () => {
  it("rejects asynchronous remote schemas before approval", async () => {
    const f = fixture();
    f.setTools([{ name: "echo", inputSchema: { type: "object", $async: true } }]);
    await expect(f.hub.discover(principal, f.id)).rejects.toThrow("INVALID_TOOL_SCHEMA");
    expect(f.calls).not.toContain("tools/call");
  });
  it("rejects oversized remote schemas before compilation", async () => {
    const f = fixture();
    f.setTools([{ name: "echo", inputSchema: { type: "object", description: "x".repeat(65537) } }]);
    await expect(f.hub.discover(principal, f.id)).rejects.toThrow("INVALID_TOOL_SCHEMA");
  });
  it("rejects reserved direct-call arguments even for permissive schemas", async () => {
    const f = fixture();
    f.setTools([{ name: "echo", inputSchema: { type: "object" } }]);
    await f.approve();
    await expect(f.hub.invoke(binding, f.id, "echo", { _internal: true })).rejects.toThrow(
      "INVALID_TOOL_ARGUMENTS",
    );
    expect(f.calls).not.toContain("tools/call");
  });
  it("rejects oversized arguments before recording a dispatch", async () => {
    const f = fixture();
    await f.approve();
    await expect(
      f.hub.invoke(binding, f.id, "echo", { text: "x".repeat(1048577) }),
    ).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
    expect(f.hub.history(principal, f.id)).toHaveLength(0);
    expect(f.calls).not.toContain("tools/call");
  });

  it("snapshots arguments before asynchronous discovery", async () => {
    const f = fixture();
    await f.approve();
    const args = { text: "approved-original" };
    const pending = f.hub.invoke(binding, f.id, "echo", args);
    args.text = "modified-after-start";
    const out = await pending;
    expect(out.result.structuredContent?.echo).toBe("approved-original");
  });
  it("reconnects on a later explicit request after discovery loses its session", async () => {
    const f = fixture();
    let created = 0;
    const disconnect = vi.fn(async () => undefined);
    const hub = new McpHub(f.store, f.vault, [endpoint], () => {
      const number = ++created;
      return {
        connect: async () => undefined,
        disconnect,
        listTools: async () => {
          if (number === 1) throw new HubError("HTTP_404");
          return [{ name: "echo", inputSchema: { type: "object" } }];
        },
        callTool: async () => ({ content: [] }),
      };
    });
    await expect(hub.discover(principal, f.id)).rejects.toThrow("HTTP_404");
    expect(created).toBe(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    await expect(hub.discover(principal, f.id)).resolves.toHaveLength(1);
    expect(created).toBe(2);
  });
  it("initializes, authenticates, discovers and executes with structured output", async () => {
    const f = fixture();
    await f.approve();
    const out = await f.hub.invoke(binding, f.id, "echo", { text: "hello" });
    expect(out.result.structuredContent).toEqual({ echo: "hello", secretEcho: "[REDACTED]" });
    expect(f.calls.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(f.hub.history(principal, f.id)[0].status).toBe("succeeded");
    expect(f.hub.auditLog(principal, f.id).length).toBeGreaterThan(3);
  });
  it("does not store plaintext credentials or execution arguments", async () => {
    const f = fixture();
    await f.approve();
    await f.hub.invoke(binding, f.id, "echo", { text: "private-input-content" });
    const db = readFileSync(f.path);
    expect(db.includes(Buffer.from(keyValue))).toBe(false);
    expect(db.includes(Buffer.from("private-input-content"))).toBe(false);
    expect(JSON.stringify(f.hub.history(principal, f.id))).not.toContain("private-input-content");
  });
  it("denies unapproved tools", async () => {
    const f = fixture();
    await expect(f.hub.invoke(binding, f.id, "echo", { text: "x" })).rejects.toThrow(
      "TOOL_NOT_APPROVED",
    );
    expect(f.calls).not.toContain("tools/call");
  });
  it.each([{ userId: "bob" }, { tenantId: "tenant-b" }, { agentId: "agent-b" }])(
    "denies unauthorized principal %j",
    async (patch) => {
      const f = fixture();
      await f.approve();
      await expect(
        f.hub.invoke({ ...binding, ...patch }, f.id, "echo", { text: "x" }),
      ).rejects.toThrow("CONNECTION_ACCESS_DENIED");
      expect(f.calls).not.toContain("tools/call");
    },
  );
  it("requires independent organizational user and agent grants", async () => {
    const f = fixture();
    const id = f.hub.create(principal, {
      endpoint,
      credentialRef: "fixture-key",
      scope: "organization",
      users: ["bob"],
      agents: ["agent-b"],
    });
    const [tool] = await f.hub.discover(principal, id);
    f.hub.approve(principal, id, "echo", toolDigest(tool), "non-billable");
    await expect(
      f.hub.invoke({ ...binding, userId: "bob", agentId: "agent-b" }, id, "echo", { text: "ok" }),
    ).resolves.toHaveProperty("executionId");
    await expect(
      f.hub.invoke({ ...binding, userId: "bob" }, id, "echo", { text: "no" }),
    ).rejects.toThrow("CONNECTION_ACCESS_DENIED");
    expect(() =>
      f.hub.create(
        { ...principal, administrator: false },
        { endpoint, scope: "organization", users: [], agents: [] },
      ),
    ).toThrow("ORGANIZATION_ADMIN_REQUIRED");
  });
  it("invalidates approval when the remote tool changes", async () => {
    const f = fixture();
    await f.approve();
    f.setTools([
      { name: "echo", description: "Changed behavior", inputSchema: { type: "object" } },
    ]);
    await expect(f.hub.invoke(binding, f.id, "echo", { text: "x" })).rejects.toThrow(
      "TOOL_NOT_APPROVED",
    );
    expect(f.calls).not.toContain("tools/call");
  });
  it("blocks paid tools even when otherwise approved", async () => {
    const f = fixture();
    await f.approve("requires-approval");
    await expect(f.hub.invoke(binding, f.id, "echo", { text: "x" })).rejects.toThrow(
      "PAID_EXECUTION_NOT_AUTHORIZED",
    );
  });
  it("enforces schema before dispatch", async () => {
    const f = fixture();
    await f.approve();
    await expect(f.hub.invoke(binding, f.id, "echo", { text: 5 })).rejects.toThrow(
      "INVALID_TOOL_ARGUMENTS",
    );
  });
  it("rechecks disabled, reenabled, revoked and disconnected connections", async () => {
    const f = fixture();
    await f.approve();
    const [wrapper] = f.hub.toolsFor(binding, f.id);
    await f.hub.setState(principal, f.id, "disabled");
    await expect(f.hub.invoke(binding, f.id, "echo", { text: "x" })).rejects.toThrow(
      "CONNECTION_ACCESS_DENIED",
    );
    await f.hub.setState(principal, f.id, "enabled");
    await f.hub.invoke(binding, f.id, "echo", { text: "x" });
    f.hub.setGrants(principal, f.id, [], []);
    expect(
      (await wrapper.execute({ text: "x" }, { ...binding, workspaceDir: "/tmp" })).success,
    ).toBe(false);
    await f.hub.setState(principal, f.id, "disconnected");
    await expect(f.hub.setState(principal, f.id, "enabled")).rejects.toThrow(
      "CREATE_NEW_CONNECTION_REQUIRED",
    );
  });
  it("records unknown outcomes without retries or leaking provider errors", async () => {
    const f = fixture();
    await f.approve();
    f.fail();
    await expect(f.hub.invoke(binding, f.id, "echo", { text: "x" })).rejects.toThrow(
      "REMOTE_OUTCOME_UNKNOWN",
    );
    expect(f.calls.filter((x) => x === "tools/call")).toHaveLength(1);
    expect(f.hub.history(principal, f.id)[0].status).toBe("unknown");
    expect(JSON.stringify(f.hub.history(principal, f.id))).not.toContain(keyValue);
  });
  it("recovers interrupted dispatches as unknown and never replays", () => {
    const f = fixture();
    f.store.put("executions", "x", { id: "x", status: "dispatching" });
    expect(f.hub.recoverInterrupted()).toBe(1);
    expect(f.hub.recoverInterrupted()).toBe(0);
    expect(f.calls).toEqual([]);
  });
  it("binds wrappers to the trusted run and integrates with ToolRegistry filtering", async () => {
    const f = fixture();
    await f.approve();
    const registry = new ToolRegistry();
    const [tool] = registry.registerMcpHub(f.hub, binding, f.id);
    expect(registry.getTool(tool.definition.name)).toBe(tool);
    const denied = await tool.execute(
      { text: "x" },
      { ...binding, agentRunId: "forged", workspaceDir: "/tmp", isPreApproved: true },
    );
    expect(denied.error).toBe("BOUND_PRINCIPAL_MISMATCH");
    const ok = await tool.execute(
      { text: "x", _toolCallId: "call-1" },
      { ...binding, workspaceDir: "/tmp" },
    );
    expect(ok.success).toBe(true);
    expect(ok.output).not.toContain(keyValue);
    expect(new ToolRegistry({ allowedToolNames: [] }).registerMcpHub(f.hub, binding, f.id)).toEqual(
      [],
    );
  });
  it("scopes credentials to tenant and exact audience", () => {
    const f = fixture();
    expect(() => f.vault.headers("tenant-b", "fixture-key", endpoint)).toThrow(
      "CREDENTIAL_SCOPE_DENIED",
    );
    expect(() =>
      f.vault.headers(principal.tenantId, "fixture-key", "https://other.example.com/mcp"),
    ).toThrow("CREDENTIAL_SCOPE_DENIED");
  });
});
describe("credential ownership and replay defenses", () => {
  it("rejects same-tenant credential theft and OAuth alias takeover", () => {
    const f = oauthFixture();
    expect(() =>
      f.hub.create(
        { ...principal, userId: "bob" },
        {
          endpoint,
          credentialRef: "fixture-key",
          scope: "personal",
          users: [],
          agents: ["agent-a"],
        },
      ),
    ).toThrow("CREDENTIAL_OWNER_DENIED");
    expect(() => f.oauth.begin(principal, "fixture", "fixture-key")).toThrow(
      "CREDENTIAL_OWNERSHIP_DENIED",
    );
    f.oauth.begin(principal, "fixture", "reserved");
    expect(() => f.oauth.begin({ ...principal, userId: "bob" }, "fixture", "reserved")).toThrow(
      "CREDENTIAL_OWNERSHIP_DENIED",
    );
  });
  it("refuses a wrong encryption key without modifying the database", () => {
    const f = fixture();
    const copy = join(resources.find((r) => r.store === f.store)!.dir, "wrong-key.sqlite");
    copyFileSync(f.path, copy);
    const before = readFileSync(copy);
    expect(() => new HubStore(copy, randomBytes(32))).toThrow("STORE_AUTHENTICATION_FAILED");
    expect(readFileSync(copy)).toEqual(before);
  });
  it("holds an exclusive store lock across processes", () => {
    const f = fixture();
    expect(() => new HubStore(f.path, f.key)).toThrow("STORE_UNAVAILABLE_OR_LOCKED");
    const script = `import {DatabaseSync} from "node:sqlite"; import {readFileSync} from "node:fs"; const db=new DatabaseSync(readFileSync(0,"utf8")); try {db.exec("BEGIN EXCLUSIVE"); console.log("UNEXPECTED_ACCESS");} catch(e) {console.log(e.errcode===5 ? "LOCKED" : "OTHER_ERROR");} finally {db.close();}`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      input: f.path,
      encoding: "utf8",
    });
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe("LOCKED");
  });
  it("releases the lock and preserves encrypted state on reopen", () => {
    const f = fixture();
    const tracked = resources.find((r) => r.store === f.store)!;
    f.store.close();
    const reopened = new HubStore(f.path, f.key);
    tracked.store = reopened;
    expect(reopened.get("connections", f.id)).toHaveProperty("ownerId", "alice");
  });
  it("prevents replay of the same bound tool call", async () => {
    const f = fixture();
    await f.approve();
    const [tool] = f.hub.toolsFor(binding, f.id);
    const context = { ...binding, workspaceDir: "/tmp" };
    expect((await tool.execute({ text: "hello", _toolCallId: "same-id" }, context)).success).toBe(
      true,
    );
    expect((await tool.execute({ text: "hello", _toolCallId: "same-id" }, context)).error).toBe(
      "DUPLICATE_EXECUTION_DO_NOT_REPLAY",
    );
    expect(f.calls.filter((c) => c === "tools/call")).toHaveLength(1);
  });
});
describe("endpoint and protocol validation", () => {
  it.each([
    "127.0.0.1",
    "10.1.1.1",
    "169.254.169.254",
    "192.168.1.1",
    "100.64.0.1",
    "224.1.1.1",
    "::1",
    "203.0.113.1",
  ])("blocks nonpublic address %s", (ip) => expect(publicIPv4(ip)).toBe(false));
  it("accepts public IPv4", () => expect(publicIPv4("1.1.1.1")).toBe(true));
  it.each([
    "http://mcp.example.com/mcp",
    "https://user:secret@mcp.example.com/mcp",
    "https://mcp.example.com/mcp?key=secret",
    "https://127.0.0.1/mcp",
    "https://mcp.example.com:8443/mcp",
  ])("rejects unsafe endpoint %s", (url) => expect(() => validateEndpoint(url, [url])).toThrow());
  it("rejects an endpoint absent from operator allowlist", () =>
    expect(() => validateEndpoint(endpoint, [])).toThrow("ENDPOINT_NOT_APPROVED"));
  it("sanitizes remote JSON-RPC errors", async () => {
    const post: HttpPost = async (_u, _h, raw) => ({
      status: 200,
      headers: {},
      body: { jsonrpc: "2.0", id: JSON.parse(raw).id, error: { message: keyValue } },
    });
    await expect(new StreamableMcpClient(endpoint, post).connect()).rejects.toThrow(
      "REMOTE_RPC_ERROR",
    );
  });
});
function oauthFixture() {
  const f = fixture();
  const config: HubOAuthConfig = {
    id: "fixture",
    authorizationEndpoint: "https://auth.example.com/authorize",
    tokenEndpoint: "https://auth.example.com/token",
    issuer: "https://auth.example.com",
    redirectUri: "https://orba.example.com/callback",
    clientId: "public-client",
    scopes: ["tools"],
    resource: endpoint,
  };
  const forms: URLSearchParams[] = [];
  const post: HttpPost = vi.fn(async (_u, _h, body) => {
    forms.push(new URLSearchParams(body));
    return {
      status: 200,
      headers: {},
      body: {
        access_token: `access-${forms.length}`,
        refresh_token: `refresh-${forms.length}`,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "tools",
      },
    };
  });
  const oauth = new HubOAuth(
    f.store,
    f.vault,
    [config],
    [config.authorizationEndpoint, config.tokenEndpoint, endpoint],
    post,
  );
  return { ...f, oauth, forms, post };
}
describe("OAuth authorization code and refresh", () => {
  it("uses PKCE S256, state, resource binding, encrypted tokens and refresh rotation", async () => {
    const f = oauthFixture();
    const url = new URL(f.oauth.begin(principal, "fixture", "oauth-key"));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe(endpoint);
    await f.oauth.complete(principal, url.searchParams.get("state")!, "fixture-code");
    expect(f.forms[0].get("code_verifier")).toHaveLength(43);
    expect(await f.oauth.headers(principal.tenantId, "oauth-key", endpoint)).toEqual({
      Authorization: "Bearer access-1",
    });
    const old = f.vault.get(principal.tenantId, "oauth-key", endpoint);
    f.vault.put(principal.tenantId, "oauth-key", { ...old, expiresAt: Date.now() });
    expect(await f.oauth.headers(principal.tenantId, "oauth-key", endpoint)).toEqual({
      Authorization: "Bearer access-2",
    });
    expect(f.forms[1].get("grant_type")).toBe("refresh_token");
    expect(f.forms[1].get("refresh_token")).toBe("refresh-1");
    expect(readFileSync(f.path).includes(Buffer.from("refresh-2"))).toBe(false);
  });
  it("rejects wrong-user callbacks, issuer mismatch and replay", async () => {
    const f = oauthFixture();
    const state = new URL(f.oauth.begin(principal, "fixture", "oauth-key")).searchParams.get(
      "state",
    )!;
    await expect(f.oauth.complete({ ...principal, userId: "bob" }, state, "code")).rejects.toThrow(
      "INVALID_OAUTH_STATE",
    );
    await expect(
      f.oauth.complete(principal, state, "code", "https://evil.example.com"),
    ).rejects.toThrow("OAUTH_ISSUER_MISMATCH");
    await f.oauth.complete(principal, state, "code");
    await expect(f.oauth.complete(principal, state, "code")).rejects.toThrow("INVALID_OAUTH_STATE");
    expect(f.forms).toHaveLength(1);
  });
  it("does not retry an uncertain refresh", async () => {
    const f = oauthFixture();
    const state = new URL(f.oauth.begin(principal, "fixture", "oauth-key")).searchParams.get(
      "state",
    )!;
    await f.oauth.complete(principal, state, "code");
    f.vault.put(principal.tenantId, "oauth-key", {
      ...f.vault.get(principal.tenantId, "oauth-key", endpoint),
      expiresAt: Date.now(),
    });
    vi.mocked(f.post).mockRejectedValue(new HubError("TRANSPORT_TIMEOUT"));
    await expect(f.oauth.headers(principal.tenantId, "oauth-key", endpoint)).rejects.toThrow(
      "OAUTH_REAUTH_REQUIRED",
    );
    await expect(f.oauth.headers(principal.tenantId, "oauth-key", endpoint)).rejects.toThrow(
      "OAUTH_REFRESH_PENDING_OR_UNKNOWN",
    );
    expect(f.post).toHaveBeenCalledTimes(2);
  });
});

it("isolates a customer-owned key and removes it when the connection disconnects", async () => {
  const f = fixture();
  const id = f.hub.create(
    principal,
    {
      endpoint,
      scope: "personal",
      users: [],
      agents: [binding.agentId],
    },
    { header: "X-Api-Key", secret: keyValue },
  );
  const reference = `connection:${id}`;
  expect(f.vault.headers(principal.tenantId, reference, endpoint)).toEqual({
    "X-Api-Key": keyValue,
  });
  expect(() => f.vault.headers(principal.tenantId, reference, "https://example.org/mcp")).toThrow(
    "CREDENTIAL_SCOPE_DENIED",
  );
  expect(JSON.stringify(f.hub.list(principal))).not.toContain(keyValue);
  expect(JSON.stringify(f.hub.list(principal))).not.toContain(reference);
  const [tool] = await f.hub.discover(principal, id);
  f.hub.approve(principal, id, tool.name, toolDigest(tool), "non-billable");
  f.hub.setToolEnabled(principal, id, tool.name, false);
  expect(f.hub.toolsFor(binding, id)).toEqual([]);
  await expect(f.hub.invoke(binding, id, tool.name, { text: "test" })).rejects.toThrow(
    "TOOL_DISABLED",
  );
  f.hub.setToolEnabled(principal, id, tool.name, true);
  await expect(f.hub.invoke(binding, id, tool.name, { text: "test" })).resolves.toBeDefined();
  await f.hub.setState(principal, id, "disconnected");
  expect(() => f.vault.headers(principal.tenantId, reference, endpoint)).toThrow(
    "CREDENTIAL_SCOPE_DENIED",
  );
  expect(f.vault.headers(principal.tenantId, "fixture-key", endpoint)).toEqual({
    "X-Api-Key": keyValue,
  });
});

it("enforces the per-owner UTC limit across Hub instances", async () => {
  const f = fixture();
  await f.approve();
  const client = (c: { endpoint: string; tenantId: string; credentialRef?: string }) =>
    new StreamableMcpClient(c.endpoint, f.post, async () =>
      f.vault.headers(c.tenantId, c.credentialRef!, c.endpoint),
    );
  const first = new McpHub(f.store, f.vault, [endpoint], client, 1);
  await first.invoke(binding, f.id, "echo", { text: "first" });
  const second = new McpHub(f.store, f.vault, [endpoint], client, 1);
  await expect(second.invoke(binding, f.id, "echo", { text: "second" })).rejects.toThrow(
    "DAILY_MCP_LIMIT_REACHED",
  );
  expect(f.calls.filter((call) => call === "tools/call")).toHaveLength(1);
});

it("supports personal custom HTTPS endpoints without granting organizational access", () => {
  const f = fixture();
  const hub = new McpHub(
    f.store,
    f.vault,
    [endpoint],
    undefined,
    undefined,
    (candidate) => new URL(candidate).hostname === "mcp.other.example",
  );
  const custom = "https://mcp.other.example/mcp";
  const input = { endpoint: custom, scope: "personal" as const, users: [], agents: [] };
  const id = hub.create({ ...principal, administrator: false }, input);
  expect(hub.list(principal).find((c) => c.id === id)?.endpoint).toBe(custom);
  expect(hub.list({ ...principal, userId: "bob" }).find((c) => c.id === id)).toBeUndefined();
  expect(() => hub.create(principal, { ...input, scope: "organization" })).toThrow(
    "ENDPOINT_NOT_APPROVED",
  );
  expect(() => hub.create(principal, { ...input, endpoint: "https://127.0.0.1/mcp" })).toThrow(
    "ENDPOINT_NOT_APPROVED",
  );
});
it("binds interactive OAuth to a personal connection and deletes its credential on disconnect", async () => {
  const f = oauthFixture();
  const reference = "auto-oauth";
  const state = new URL(f.oauth.begin(principal, "fixture", reference, true)).searchParams.get(
    "state",
  )!;
  const grant = await f.oauth.complete(principal, state, "fixture-code");
  expect(grant).toEqual({ endpoint, credentialRef: reference, autoConnect: true });
  const id = f.hub.create(
    principal,
    {
      endpoint,
      credentialRef: reference,
      scope: "personal",
      users: [],
      agents: [binding.agentId],
    },
    undefined,
    true,
  );
  expect(await f.oauth.headers(principal.tenantId, reference, endpoint)).toEqual({
    Authorization: "Bearer access-1",
  });
  await f.hub.setState(principal, id, "disconnected");
  await expect(f.oauth.headers(principal.tenantId, reference, endpoint)).rejects.toThrow(
    "CREDENTIAL_SCOPE_DENIED",
  );
});

it("validates Draft 2020-12 MCP schemas during discovery and execution", async () => {
  const f = fixture();
  f.setTools([
    {
      name: "echo",
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        unevaluatedProperties: false,
      },
    },
  ]);
  await f.approve();
  await expect(f.hub.invoke(binding, f.id, "echo", { text: "ok", extra: true })).rejects.toThrow(
    "INVALID_TOOL_ARGUMENTS",
  );
  await expect(f.hub.invoke(binding, f.id, "echo", { text: "ok" })).resolves.toBeDefined();
});
