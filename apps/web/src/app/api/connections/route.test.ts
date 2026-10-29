import { createHash } from "node:crypto";
import { IntegrationsManager } from "@orbaagent/agent-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { GET, POST } from "./route";
import { POST as verify } from "./verify/route";
const request = (method: string, body?: unknown, key = "one") =>
  new Request("https://orbaagent.dev/api/connections", {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
beforeEach(() => {
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("one")]: { tenantId: "a", userId: "same" },
      [hash("two")]: { tenantId: "b", userId: "same" },
    }),
  );
  vi.stubEnv("GITHUB_TOKEN", "synthetic-server-credential");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected provider request");
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("connection HTTP boundary until a scoped vault is integrated", () => {
  it("does not expose global credentials or another principal's connection status", async () => {
    const manager = IntegrationsManager.getInstance();
    const read = vi.spyOn(manager, "getIntegrations");
    for (const key of ["one", "two"]) {
      const res = await GET(request("GET", undefined, key));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.integrations.length).toBeGreaterThan(0);
      expect(
        data.integrations.every(
          (v: { connected: boolean; accountName?: string }) => !v.connected && !v.accountName,
        ),
      ).toBe(true);
      expect(data.status).toBe("CREDENTIAL_STORE_UNAVAILABLE");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "does not accept a caller-set connected=%s or mutate process credentials",
    async (connected) => {
      const res = await POST(
        request("POST", { status: { name: "github", connected }, token: "private-user-token" }),
      );
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain("private-user-token");
      expect(process.env.GITHUB_TOKEN).toBe("synthetic-server-credential");
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each(["github", "slack", "google_calendar", "teams", "linear", "asana", "unknown"])(
    "does not fabricate verification for %s",
    async (provider) => {
      const res = await verify(request("POST", { provider }));
      const data = await res.json();
      expect(res.status).toBe(503);
      expect(data.success).toBe(false);
      expect(data.status).toBe("CREDENTIAL_STORE_UNAVAILABLE");
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("authenticates reads, writes and verification", async () => {
    expect((await GET(request("GET", undefined, "wrong"))).status).toBe(401);
    expect((await POST(request("POST", {}, "wrong"))).status).toBe(401);
    expect((await verify(request("POST", {}, "wrong"))).status).toBe(401);
  });
});
