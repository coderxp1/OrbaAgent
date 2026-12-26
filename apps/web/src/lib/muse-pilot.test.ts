import { afterEach, expect, it, vi } from "vitest";
import { pilotGateway, pilotSelected } from "./muse-pilot";

const identity = { authenticated: true, tenantId: "tenant", userId: "owner" };
afterEach(() => vi.unstubAllEnvs());

it("requires the server switch and the exact authenticated pilot conversation", () => {
  vi.stubEnv("ORBA_MUSE_TENANT", "tenant");
  vi.stubEnv("ORBA_MUSE_USER", "owner");
  vi.stubEnv("ORBA_MUSE_CONVERSATION", "thread");
  vi.stubEnv("ORBA_MUSE_PILOT", undefined);
  expect(pilotSelected(identity, "thread")).toBe(false);
  vi.stubEnv("ORBA_MUSE_PILOT", "true");
  expect(pilotSelected(identity, "thread")).toBe(true);
  expect(pilotSelected({ ...identity, authenticated: false }, "thread")).toBe(false);
  expect(pilotSelected({ ...identity, tenantId: "other" }, "thread")).toBe(false);
  expect(pilotSelected({ ...identity, userId: "other" }, "thread")).toBe(false);
  expect(pilotSelected(identity, "other")).toBe(false);
  expect(pilotSelected(identity, null)).toBe(false);
  vi.stubEnv("ORBA_MUSE_API_APPROVED", undefined);
  expect(() => pilotGateway(identity, "thread", "run", new AbortController().signal)).toThrow(
    "unavailable",
  );
  vi.stubEnv("ORBA_MUSE_API_APPROVED", "true");
  vi.stubEnv("ORBA_IONOS_ONLY", "true");
  expect(() => pilotGateway(identity, "thread", "run", new AbortController().signal)).toThrow(
    "unavailable",
  );
});
