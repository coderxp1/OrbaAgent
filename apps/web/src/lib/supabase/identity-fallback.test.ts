import { describe, expect, it } from "vitest";
import { loadAccount } from "./identity";

// Minimal query-builder stub: every table resolves to the configured row (or null).
function clientWith(rows: Record<string, unknown | null>) {
  return {
    from(table: string) {
      const row = rows[table] ?? null;
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: row, error: null }),
      };
      return q;
    },
  } as never;
}

const baseUser = {
  id: "u-1",
  email: "a@b.c",
  email_confirmed_at: "2026-01-01T00:00:00Z",
  identities: [{ provider: "email", identity_data: {} }],
  user_metadata: {},
} as never;

describe("loadAccount role/plan resolution", () => {
  it("falls back to service-role-managed app_metadata while schema rows are absent", async () => {
    const user = {
      ...(baseUser as object),
      app_metadata: { orba_role: "administrator", orba_plan: "pro" },
    } as never;
    const acct = await loadAccount(clientWith({}), user);
    expect(acct.role).toBe("administrator");
    expect(acct.entitlements.plan).toBe("pro");
    expect(acct.entitlements.source).toBe("manual");
  });

  it("prefers schema rows over app_metadata once they exist", async () => {
    const user = {
      ...(baseUser as object),
      app_metadata: { orba_role: "administrator", orba_plan: "pro" },
    } as never;
    const acct = await loadAccount(
      clientWith({
        profiles: { role: "user", display_name: null, avatar_url: null },
        entitlements: { plan: "free", source: "default", status: "active", expires_at: null },
      }),
      user,
    );
    expect(acct.role).toBe("user");
    expect(acct.entitlements.plan).toBe("free");
  });

  it("ignores unknown or user-supplied values and defaults to user/free", async () => {
    const user = {
      ...(baseUser as object),
      app_metadata: { orba_role: "root", orba_plan: "unlimited" },
      user_metadata: { orba_role: "administrator", orba_plan: "pro" },
    } as never;
    const acct = await loadAccount(clientWith({}), user);
    expect(acct.role).toBe("user");
    expect(acct.entitlements.plan).toBe("free");
  });
});
