import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAccountWorkspace, resetAccountWorkspaceCache } from "./account-workspaces";

const env = {
  NEXT_PUBLIC_SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
};
const uid = "7506a229-6f82-4795-a6d5-6961674e1f6b";

describe("account-backed ingest workspaces", () => {
  beforeEach(() => resetAccountWorkspaceCache());

  it("accepts a UUID workspace only when it resolves to an existing auth user", async () => {
    const lookup = vi.fn(async (id: string) => id === uid);
    expect(await isAccountWorkspace(uid, { env, lookup })).toBe(true);
    expect(await isAccountWorkspace("00000000-0000-4000-8000-000000000000", { env, lookup })).toBe(
      false,
    );
  });

  it("never consults the provider for non-UUID or when Supabase is not configured", async () => {
    const lookup = vi.fn(async () => true);
    expect(await isAccountWorkspace("default-tenant", { env, lookup })).toBe(false);
    expect(await isAccountWorkspace("../etc", { env, lookup })).toBe(false);
    expect(await isAccountWorkspace(uid, { env: {}, lookup })).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("caches positive answers briefly and treats lookup failures as a rejection", async () => {
    let t = 1_000_000;
    const lookup = vi.fn(async () => true);
    expect(await isAccountWorkspace(uid, { env, lookup, now: () => t })).toBe(true);
    expect(await isAccountWorkspace(uid, { env, lookup, now: () => t + 1000 })).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
    t += 10 * 60_000;
    const failing = vi.fn(async () => {
      throw new Error("network");
    });
    expect(await isAccountWorkspace(uid, { env, lookup: failing, now: () => t })).toBe(false);
  });
});
