import { createMcpToken } from "@/lib/auth/mcp-token";
import { afterEach, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

afterEach(() => vi.unstubAllEnvs());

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
