import { afterEach, expect, it, vi } from "vitest";
import { getProvidersAuthStatus } from "./health.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("checks OpenRouter credentials against the authenticated key endpoint", async () => {
  vi.stubEnv("LANGDOCK_API_KEY", "");
  vi.stubEnv("Langdock_API_KEY", "");
  vi.stubEnv("OPENROUTER_BASE_URL", "https://provider.example/v1/");
  vi.stubEnv("OPENROUTER_API_KEY", "fixture");
  const fetcher = vi.fn(
    async (url: string) => new Response(null, { status: url.endsWith("/key") ? 401 : 200 }),
  );
  vi.stubGlobal("fetch", fetcher);
  expect((await getProvidersAuthStatus()).openrouterAuth).toBe("FAIL");
  expect(fetcher).toHaveBeenCalledWith(
    "https://provider.example/v1/key",
    expect.objectContaining({ headers: { Authorization: "Bearer fixture" } }),
  );
});
