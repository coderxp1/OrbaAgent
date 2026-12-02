import { resolveRequestIdentity } from "@/lib/auth/guard";
import { verifyMcpToken } from "@/lib/auth/mcp-token";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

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
