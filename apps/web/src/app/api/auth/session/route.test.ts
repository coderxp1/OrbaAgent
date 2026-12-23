import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

function exchangeRequest(credential: string): Request {
  return new Request("https://orba.test/api/auth/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential }),
  });
}

describe("POST /api/auth/session throttling (Register #15)", () => {
  beforeEach(() => {
    vi.stubEnv("ORBA_SESSION_SECRET", "test-only-session-secret-at-least-32-characters");
    // No API keys configured: every presented credential fails verification
    // with 401, which is exactly the guessing traffic the throttle bounds.
    vi.stubEnv("ORBA_API_KEYS", "");
    vi.stubEnv("ORBA_SESSIONS", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a missing credential before any verification", async () => {
    const response = await POST(exchangeRequest(""));
    expect(response.status).toBe(400);
  });

  it("returns 429 after the per-client budget is exhausted", async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await POST(exchangeRequest("bogus-credential"));
      expect(response.status).toBe(401);
    }
    const throttled = await POST(exchangeRequest("bogus-credential"));
    expect(throttled.status).toBe(429);
    const body = (await throttled.json()) as { code?: string };
    expect(body.code).toBe("RATE_LIMITED");
  });
});
