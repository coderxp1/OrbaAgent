import { afterEach, expect, it, vi } from "vitest";
import { createRunToken, verifyRunToken } from "./run-token.js";

const SCOPE = {
  tenantId: "tenant-1",
  userId: "user-1",
  conversationId: "session_1796752253768",
  runId: "run_abc",
};

afterEach(() => vi.unstubAllEnvs());

it("mints and verifies a credential bound to user and conversation", () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  const minted = createRunToken(SCOPE);
  expect(minted).toMatch(/^orba_run_/);
  const verified = verifyRunToken(minted);
  expect(verified?.tenantId).toBe("tenant-1");
  expect(verified?.userId).toBe("user-1");
  expect(verified?.conversationId).toBe("session_1796752253768");
  expect(verified?.runId).toBe("run_abc");
});

it("rejects tampered, expired and foreign-secret credentials", () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  const minted = createRunToken(SCOPE);
  expect(minted).not.toBeNull();
  expect(verifyRunToken(minted!.slice(0, -2) + "xx")).toBeNull();
  const stale = createRunToken(SCOPE, -10);
  expect(verifyRunToken(stale)).toBeNull();
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "another-deployment-secret-at-least-32-characters");
  expect(verifyRunToken(minted)).toBeNull();
});

it("refuses to mint without a configured secret", () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "");
  vi.stubEnv("ORBA_SESSION_SECRET", "");
  expect(createRunToken(SCOPE)).toBeNull();
  expect(verifyRunToken("orba_run_whatever.sig")).toBeNull();
});
