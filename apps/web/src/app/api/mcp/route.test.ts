import { createMcpToken } from "@/lib/auth/mcp-token";
import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";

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
