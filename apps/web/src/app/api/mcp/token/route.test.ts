import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import { verifyMcpToken } from "@/lib/auth/mcp-token";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as mcp } from "../route";
import { DELETE, GET, POST } from "./route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: () => null,
  resolveRequestIdentity: vi.fn(),
}));

const account = {
  authenticated: true,
  source: "supabase",
  tenantId: "pilot",
  userId: "pilot",
  role: "user",
} as const;
const endpoint = "https://staging.orbaagent.dev/api/mcp/token";
const mint = (scope = "workspace", origin = "https://staging.orbaagent.dev") =>
  POST(new Request(`${endpoint}?scope=${scope}`, { method: "POST", headers: { Origin: origin } }));

beforeEach(() => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "fixture-signing-key-with-at-least-thirty-two-characters");
  vi.stubEnv("ORBA_MCP_CHAT_ENABLED", "true");
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", "pilot");
  vi.stubEnv("ALLOWED_ORIGINS", "https://staging.orbaagent.dev");
  vi.mocked(resolveRequestIdentity).mockResolvedValue({ identity: account, mode: "required" });
});

afterEach(() => vi.unstubAllEnvs());

it("issues the pilot one chat-enabled workspace token and preserves older clients", async () => {
  for (const [requestScope, chat] of [
    ["workspace", true],
    ["chat", true],
    ["", false],
  ] as const) {
    const response = await mint(requestScope);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(verifyMcpToken((await response.json()).token)).toEqual({
      status: "valid",
      scope: { tenantId: "pilot", userId: "pilot", chat },
    });
  }
});

it("restricts workspace credentials to project access when chat is disabled", async () => {
  vi.stubEnv("ORBA_MCP_CHAT_ENABLED", "false");
  const response = await mint();
  expect(response.status).toBe(200);
  expect(verifyMcpToken((await response.json()).token)).toMatchObject({
    status: "valid",
    scope: { chat: false },
  });
  expect((await mint("chat")).status).toBe(403);
});

it("rejects token creation from a foreign origin", async () => {
  expect((await mint("workspace", "https://example.test")).status).toBe(403);
});

it("keeps one reusable workspace key until its owner revokes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orba-mcp-key-"));
  vi.stubEnv("ORBA_MCP_KEYS_DB_FILE", join(dir, "keys.sqlite"));
  const keyRequest = (method = "GET", origin = "https://staging.orbaagent.dev") =>
    new Request(`${endpoint}?scope=workspace`, { method, headers: { Origin: origin } });
  try {
    expect(await (await GET(keyRequest())).json()).toEqual({ persistent: true, active: false });
    const issue = await mint();
    expect(issue.status).toBe(200);
    expect(issue.headers.get("Cache-Control")).toBe("no-store");
    const { token, expiresAt } = await issue.json();
    expect(token).toMatch(/^orba_mcp_key_[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBeNull();
    expect(await (await GET(keyRequest())).json()).toEqual({ persistent: true, active: true });
    expect((await mint()).status).toBe(409);

    const list = () =>
      mcp(
        new Request("https://staging.orbaagent.dev/api/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 365 * 24 * 60 * 60 * 1000);
    try {
      const listed = await list();
      expect(listed.status).toBe(200);
      expect((await listed.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual(
        ["list_projects", "chat_with_orba"],
      );
      expect((await DELETE(keyRequest("DELETE", "https://example.test"))).status).toBe(403);
      vi.mocked(resolveRequestIdentity).mockResolvedValueOnce({
        identity: { ...account, userId: "another-user", tenantId: "another-user" },
        mode: "required",
      });
      expect((await DELETE(keyRequest("DELETE"))).status).toBe(403);
      expect((await list()).status).toBe(200);
      expect((await DELETE(keyRequest("DELETE"))).status).toBe(204);
      expect((await list()).status).toBe(401);
      const replacement = await (await mint()).json();
      expect(replacement.token).not.toBe(token);
      expect((await list()).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
