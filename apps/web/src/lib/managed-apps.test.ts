import { afterEach, expect, it, vi } from "vitest";
import { connectorOwner, managedApps } from "./managed-apps";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("only returns active private accounts for the verified tenant/user and mapped config", async () => {
  const who = { tenantId: "a", userId: "same" };
  const owner = connectorOwner(who);
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "test_key");
  vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", '{"gmail":"ac_test"}');
  const account = {
    toolkit: { slug: "gmail" },
    auth_config: { id: "ac_test" },
    id: "ca_one",
    user_id: owner,
    status: "ACTIVE",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        items: [
          account,
          { ...account, user_id: connectorOwner({ ...who, tenantId: "b" }) },
          { ...account, status: "REVOKED" },
          { ...account, experimental: { account_type: "SHARED" } },
          { ...account, auth_config: { id: "other" } },
        ],
        next_cursor: null,
        total_pages: 1,
        current_page: 1,
        total_items: 5,
      }),
    ),
  );
  expect(await managedApps()!.accounts(who)).toEqual([{ app: "gmail", id: "ca_one" }]);
});
