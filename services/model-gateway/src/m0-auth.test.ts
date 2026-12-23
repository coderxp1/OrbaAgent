import { afterEach, describe, expect, it, vi } from "vitest";
import { createModelGatewayServer } from "./server.js";

afterEach(() => vi.unstubAllEnvs());

describe("M0 administrative authentication", () => {
  it.each([undefined, "", " ", "undefined", "null", "short", "bad token with spaces"])(
    "rejects absent or malformed admin configuration: %s",
    async (configured) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ORBA_ADMIN_TOKEN", configured);
      vi.stubEnv("ADMIN_API_KEY", undefined);
      const server = createModelGatewayServer();
      try {
        for (const url of ["/v1/models", "/v1/audit/logs"]) {
          const response = await server.inject({
            method: "GET",
            url,
            headers: { authorization: `Bearer ${configured}` },
          });
          expect(response.statusCode).toBe(401);
        }
      } finally {
        await server.close();
      }
    },
  );
  it("requires valid authentication in development as well", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ORBA_ADMIN_TOKEN", undefined);
    vi.stubEnv("ADMIN_API_KEY", undefined);
    const server = createModelGatewayServer();
    try {
      expect((await server.inject({ method: "GET", url: "/v1/models" })).statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });
  it("allows only an exact valid credential", async () => {
    const token = "m0-synthetic-administrator-token-32-bytes";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ORBA_ADMIN_TOKEN", token);
    vi.stubEnv("ADMIN_API_KEY", undefined);
    const server = createModelGatewayServer();
    try {
      for (const [header, status] of [
        [`Bearer ${token}`, 200],
        [`Bearer ${token}x`, 401],
        ["Bearer undefined", 401],
      ] as const) {
        expect(
          (
            await server.inject({
              method: "GET",
              url: "/v1/models",
              headers: { authorization: header },
            })
          ).statusCode,
        ).toBe(status);
      }
    } finally {
      await server.close();
    }
  });
});
