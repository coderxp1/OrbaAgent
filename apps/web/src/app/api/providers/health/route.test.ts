import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getProvidersAuthStatus = vi.fn();
const resolveRequestIdentity = vi.fn();

vi.mock("@orbaagent/model-gateway", () => ({
  getProvidersAuthStatus: () => getProvidersAuthStatus(),
}));

vi.mock("@/lib/auth/guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/guard")>();
  return {
    ...actual,
    resolveRequestIdentity: (request: Request) => resolveRequestIdentity(request),
  };
});

import { GET } from "./route";

const STATUS_SENTINEL = {
  providers: [{ id: "sentinel-provider", configured: true, models: 3 }],
};

function healthRequest(): Request {
  return new Request("https://orba.test/api/providers/health");
}

describe("GET /api/providers/health disclosure (Register #17)", () => {
  beforeEach(() => {
    getProvidersAuthStatus.mockReset();
    resolveRequestIdentity.mockReset();
    getProvidersAuthStatus.mockResolvedValue(STATUS_SENTINEL);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives unauthenticated callers a bare liveness body and never computes provider status", async () => {
    resolveRequestIdentity.mockResolvedValue({
      identity: { authenticated: false },
      mode: "optional",
    });
    const response = await GET(healthRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(getProvidersAuthStatus).not.toHaveBeenCalled();
  });

  it("gives authenticated non-administrators the same bare liveness body", async () => {
    resolveRequestIdentity.mockResolvedValue({
      identity: { authenticated: true, role: "member" },
      mode: "required",
    });
    const response = await GET(healthRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(getProvidersAuthStatus).not.toHaveBeenCalled();
  });

  it("returns the detailed provider status to an administrator", async () => {
    resolveRequestIdentity.mockResolvedValue({
      identity: { authenticated: true, role: "administrator" },
      mode: "required",
    });
    const response = await GET(healthRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(STATUS_SENTINEL);
    expect(getProvidersAuthStatus).toHaveBeenCalledTimes(1);
  });

  it("returns a generic error body without internal error text when status computation fails", async () => {
    resolveRequestIdentity.mockResolvedValue({
      identity: { authenticated: true, role: "administrator" },
      mode: "required",
    });
    getProvidersAuthStatus.mockRejectedValue(new Error("sentinel internal detail xyz"));
    const response = await GET(healthRequest());
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("sentinel internal detail xyz");
    expect(JSON.parse(text)).toEqual({
      error: "Provider status unavailable",
      code: "PROVIDERS_HEALTH_FAILED",
    });
  });
});
