import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => (jar.has(key) ? { value: jar.get(key) } : undefined),
  }),
}));
import { GET as canonicalCallback } from "../callback/github/route";
import { GET as callback } from "./callback/route";
import { POST as disconnect, GET as disconnectGet } from "./disconnect/route";
import { GET as initiate } from "./route";
const req = (path: string, key = "owner") =>
  new Request(`https://orbaagent.dev/api/auth/github${path}`, {
    headers: { authorization: `Bearer ${key}` },
  });
beforeEach(() => {
  jar.clear();
  jar.set("orba_github_state", "expected-state");
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [createHash("sha256").update("owner").digest("hex")]: { tenantId: "tenant", userId: "owner" },
    }),
  );
  vi.stubEnv("GITHUB_TOKEN", "unchanged-global-fixture");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected exchange");
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  jar.clear();
});
describe("legacy OAuth routes fail closed until scoped storage exists", () => {
  it("does not initiate a grant with no scoped storage", async () => {
    const response = await initiate(req("?redirect_uri=https://attacker.invalid"));
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });
  it.each([callback, canonicalCallback])(
    "does not exchange or persist a token even with matching state",
    async (handler) => {
      const response = await handler(req("/callback?code=synthetic-code&state=expected-state"));
      expect(response.status).toBe(503);
      expect(fetch).not.toHaveBeenCalled();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(process.env.GITHUB_TOKEN).toBe("unchanged-global-fixture");
    },
  );
  it("still rejects mismatched state", async () => {
    expect((await callback(req("/callback?code=code&state=wrong"))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not reflect provider error text into executable HTML", async () => {
    const response = await callback(
      req("/callback?error=denied&error_description=%3Cscript%3Eevil%3C/script%3E"),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).not.toContain("script");
  });
  it("disconnect never clears global credentials or claims provider revocation", async () => {
    const response = await disconnect(req("/disconnect"));
    const result = await response.json();
    expect(response.status).toBe(503);
    expect(result.success).toBe(false);
    expect(result.legacyCookieCleared).toBe(true);
    expect(result.remoteRevocationPerformed).toBe(false);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(process.env.GITHUB_TOKEN).toBe("unchanged-global-fixture");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("GET cannot disconnect or redirect to an attacker", async () => {
    const response = await disconnectGet(req("/disconnect?redirect=https://attacker.invalid"));
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });
  it("requires authentication before any sensitive OAuth action", async () => {
    for (const handler of [initiate, callback, disconnect])
      expect((await handler(req("/callback?code=x&state=expected-state", "wrong"))).status).toBe(
        401,
      );
    expect(fetch).not.toHaveBeenCalled();
  });
});
