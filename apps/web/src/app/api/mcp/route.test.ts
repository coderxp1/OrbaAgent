import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_PLATFORM_OWNER, createPlatformMcpKey } from "@/lib/auth/mcp-keys";
import { createMcpToken } from "@/lib/auth/mcp-token";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import type { PrincipalScope } from "@orbaagent/shared/durable-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

afterEach(() => vi.unstubAllEnvs());

it("serves list_projects to the platform connection whose scope carries the platform key", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-mcp-platform-"));
  try {
    const file = join(root, "projects.sqlite");
    const hash = (v: string) => createHash("sha256").update(v).digest("hex");
    const seed = async (scope: PrincipalScope, id: string) => {
      const store = SqliteProjectStore.openExisting(file, { scope, authorize: () => true });
      try {
        await store.commit(
          { ...scope, projectId: id, idempotencyKey: "create", requestSha256: hash(id) },
          [
            {
              record: {
                ...scope,
                schemaVersion: 1,
                version: 1,
                createdAt: 10,
                updatedAt: 10,
                kind: "project",
                id,
                title: "Seeded outcome",
                status: "draft",
                taskIds: [],
                requiredTaskIds: [],
              },
              expectedVersion: null,
            },
          ],
        );
      } finally {
        store.close();
      }
    };
    SqliteProjectStore.createIsolated(file, {
      scope: MCP_PLATFORM_OWNER,
      authorize: () => true,
    }).close();
    await seed(MCP_PLATFORM_OWNER, "platform-project");
    await seed({ tenantId: "tenant-a", userId: "alice" }, "alice-project");
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", file);
    vi.stubEnv("ORBA_MCP_KEYS_DB_FILE", join(root, "mcp-keys.sqlite"));
    const created = createPlatformMcpKey();
    expect(created).toBeTruthy();
    const response = await POST(
      new Request("https://orbaagent.dev/api/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${created!.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "list_projects", arguments: { limit: 5 } },
        }),
      }),
    );
    const body = await response.json();
    expect(body.result.isError).toBeUndefined();
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.projects.map((p: { id: string }) => p.id)).toEqual(["platform-project"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("accepts the MCP initialization notification for an authenticated client", async () => {
  vi.stubEnv("ORBA_SESSION_SECRET", "test-only-session-secret-at-least-32-characters");
  const { token } = createMcpToken({ tenantId: "test-tenant", userId: "test-user" })!;
  const request = (body: object) =>
    new Request("https://orbaagent.dev/api/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
  const initialize = await POST(request({ id: 1, method: "initialize" }));
  expect((await initialize.json()).result.serverInfo.name).toBe("Orba");
  const notification = await POST(request({ method: "notifications/initialized" }));
  expect(notification.status).toBe(202);
  expect(await notification.text()).toBe("");
  const tools = await POST(request({ id: 2, method: "tools/list" }));
  expect((await tools.json()).result.tools).toEqual([
    expect.objectContaining({
      name: "list_projects",
      annotations: { readOnlyHint: true, openWorldHint: false },
    }),
  ]);
});

it("uses the independent MCP signing key and supports authenticated SSE and JSON", async () => {
  vi.stubEnv("ORBA_SESSION_SECRET", "");
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", "pilot");
  const { token } = createMcpToken({ tenantId: "pilot", userId: "pilot" })!;
  const endpoint = "https://orbaagent.dev/api/mcp";
  const request = (stream: boolean) =>
    new Request(endpoint + (stream ? "?stream=1" : ""), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
    });
  const json = await POST(request(false));
  expect(await json.json()).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
  const stream = await POST(request(true));
  expect(stream.headers.get("Content-Type")).toBe("text/event-stream");
  expect(await stream.text()).toBe(
    'event: message\ndata: {"jsonrpc":"2.0","id":9,"result":{}}\n\n',
  );
  const rejectedOrigin = await GET(
    new Request(endpoint, {
      headers: { Authorization: `Bearer ${token}`, Origin: "https://other.test" },
    }),
  );
  expect(rejectedOrigin.status).toBe(403);
  const other = createMcpToken({ tenantId: "other", userId: "other" })!;
  const rejectedScope = await GET(
    new Request(endpoint, {
      headers: { Authorization: `Bearer ${other.token}` },
    }),
  );
  expect(rejectedScope.status).toBe(401);
});

it("distinguishes rejected credentials from expired credentials without returning a token", async () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "another-deployment-secret-at-least-32-characters");
  const foreign = createMcpToken({ tenantId: "test", userId: "test" })!;
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  const own = createMcpToken({ tenantId: "test", userId: "test" })!;
  const request = (authorization: string) =>
    new Request("https://orbaagent.dev/api/mcp", { headers: { authorization } });

  for (const [authorization, reason] of [
    [`Bearer ${foreign.token}`, "rejected"],
    [`Bearer Bearer ${own.token}`, "malformed"],
  ]) {
    const response = await GET(request(authorization));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ reason });
    expect(response.headers.get("www-authenticate")).not.toContain(own.token);
  }

  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(own.expiresAt));
  try {
    const expired = await GET(request(`Bearer ${own.token}`));
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(await expired.json()).toMatchObject({ reason: "expired" });
  } finally {
    now.mockRestore();
  }
});

it("advertises chat only to a newly issued private staging chat credential", async () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", "pilot");
  vi.stubEnv("ORBA_MCP_CHAT_ENABLED", "true");
  const principal = { tenantId: "pilot", userId: "pilot" };
  const { token: readToken } = createMcpToken(principal)!;
  const { token: chatToken } = createMcpToken(principal, true)!;
  const request = (token: string, method: string, params?: object) =>
    new Request("https://staging.orbaagent.dev/api/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const list = async (token: string) =>
    (await (await POST(request(token, "tools/list"))).json()).result.tools;
  expect((await list(readToken)).map((tool: { name: string }) => tool.name)).toEqual([
    "list_projects",
  ]);
  expect((await list(chatToken)).map((tool: { name: string }) => tool.name)).toEqual([
    "list_projects",
    "chat_with_orba",
  ]);
  const args = {
    name: "chat_with_orba",
    arguments: { message: "Hello", history: [{ role: "system", content: "invalid" }] },
  };
  expect((await (await POST(request(readToken, "tools/call", args))).json()).error.code).toBe(
    -32602,
  );
  expect((await (await POST(request(chatToken, "tools/call", args))).json()).result.isError).toBe(
    true,
  );
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", undefined);
  expect((await list(chatToken)).map((tool: { name: string }) => tool.name)).toEqual([
    "list_projects",
  ]);
});
