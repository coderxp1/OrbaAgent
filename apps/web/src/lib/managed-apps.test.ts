import { afterEach, expect, it, vi } from "vitest";
import {
  ConnectorAuthorizationRequired,
  builtInReads,
  connectorOwner,
  isApp,
  isClassifiedReadOperation,
  managedApps,
} from "./managed-apps";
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

// FINDING CONN-RW-CLASS: configured operations must be positively
// classifiable as reads; write-shaped slugs are refused, never admitted.
it("classifies every built-in read as a read (pinned over the actual table)", () => {
  const operations = Object.values(builtInReads);
  expect(operations).toHaveLength(14);
  for (const operation of operations)
    expect(isClassifiedReadOperation(operation), operation).toBe(true);
});

it("classifier refuses write-shaped slugs and admits read-shaped ones", () => {
  for (const operation of [
    "GMAIL_SEND_EMAIL",
    "SLACK_POST_MESSAGE",
    "NOTION_UPDATE_PAGE",
    "GITHUB_CREATE_REPOSITORY",
    "GOOGLEDRIVE_DELETE_FILE",
    "BOX_REMOVE_ITEM",
    "ACME_SEARCH_AND_DELETE",
    "ACME_WIDGETS",
  ])
    expect(isClassifiedReadOperation(operation), operation).toBe(false);
  for (const operation of [
    "EXAMPLE_TOOLKIT_LIST_ITEMS",
    "GOOGLEDRIVE_LIST_FILES",
    "ACME_GET_WIDGET",
    "ACME_FETCH_RECORDS",
  ])
    expect(isClassifiedReadOperation(operation), operation).toBe(true);
});

it("refuses a write-shaped configured operation and keeps the built-in read in effect", () => {
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "test_key");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", '{"gmail":"GMAIL_SEND_EMAIL"}');
  expect(managedApps()!.approvedOperation("gmail")).toBe("GMAIL_FETCH_EMAILS");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("GMAIL_SEND_EMAIL"));
  warn.mockRestore();
});

it("refuses write-shaped configured operations for new apps (send, update, delete)", () => {
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "test_key");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const operation of [
    "EXAMPLE_TOOLKIT_SEND_ITEM",
    "EXAMPLE_TOOLKIT_UPDATE_ITEM",
    "EXAMPLE_TOOLKIT_DELETE_ITEM",
  ]) {
    vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", JSON.stringify({ example_toolkit: operation }));
    expect(isApp("example_toolkit"), operation).toBe(false);
    expect(managedApps()!.approvedOperation("example_toolkit")).toBeUndefined();
  }
  vi.mocked(console.warn).mockRestore();
});

it("admits a read-shaped configured operation for a new app", () => {
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "test_key");
  vi.stubEnv(
    "ORBA_COMPOSIO_APPROVED_READS",
    '{"example_toolkit":"EXAMPLE_TOOLKIT_LIST_ITEMS"}',
  );
  expect(isApp("example_toolkit")).toBe(true);
  expect(managedApps()!.approvedOperation("example_toolkit")).toBe(
    "EXAMPLE_TOOLKIT_LIST_ITEMS",
  );
});

it("keeps malformed configured policy behavior unchanged (throws)", () => {
  vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", '{"gmail":42}');
  expect(() => isApp("gmail")).toThrow("Invalid connector approval policy.");
  vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", "[]");
  expect(() => isApp("gmail")).toThrow("Invalid connector approval policy.");
  vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", '{"gmail":');
  expect(() => isApp("gmail")).toThrow();
});

// Revocation semantics (Workstream 06 verification, 2026-12-12): the
// executable set is derived from a LIVE connected-accounts listing on every
// call — managedApps() holds no account cache — so disconnecting an app must
// remove it from the executable set on the very next read, and a grant that
// was pinned to the disconnected connection (the background-job shape) must
// not silently rebind to a replacement connection.
function stubComposioAccounts(state: { ids: string[]; deleted: string[] }) {
  const who = { tenantId: "a", userId: "same" };
  const owner = connectorOwner(who);
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "test_key");
  vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", '{"gmail":"ac_test"}');
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      if (method === "DELETE") {
        state.deleted.push(url);
        state.ids = [];
        return Response.json({});
      }
      return Response.json({
        items: state.ids.map((id) => ({
          toolkit: { slug: "gmail" },
          auth_config: { id: "ac_test" },
          id,
          user_id: owner,
          status: "ACTIVE",
        })),
        next_cursor: null,
        total_pages: 1,
        current_page: 1,
        total_items: state.ids.length,
      });
    }),
  );
  return who;
}

it("disconnect removes the app from the executable set on the next read", async () => {
  const state = { ids: ["ca_one"], deleted: [] as string[] };
  const who = stubComposioAccounts(state);
  const service = managedApps()!;
  expect(await service.accounts(who)).toEqual([{ app: "gmail", id: "ca_one" }]);
  await expect(service.authorizedRead(who, "gmail")).resolves.toEqual({
    connectionId: "ca_one",
    operation: "GMAIL_FETCH_EMAILS",
  });
  await service.disconnect(who, "gmail");
  expect(state.deleted).toHaveLength(1);
  expect(await service.accounts(who)).toEqual([]);
  await expect(service.authorizedRead(who, "gmail")).rejects.toBeInstanceOf(
    ConnectorAuthorizationRequired,
  );
});

it("a grant pinned to a disconnected connection does not rebind to its replacement", async () => {
  const state = { ids: ["ca_one"], deleted: [] as string[] };
  const who = stubComposioAccounts(state);
  const service = managedApps()!;
  const grant = await service.authorizedRead(who, "gmail");
  // The connection is disconnected and later replaced by a fresh connection
  // for the same app (new connected-account id).
  state.ids = ["ca_two"];
  await expect(service.authorizedRead(who, "gmail", grant)).rejects.toBeInstanceOf(
    ConnectorAuthorizationRequired,
  );
  // A fresh, unpinned read resolves against the live replacement connection.
  await expect(service.authorizedRead(who, "gmail")).resolves.toEqual({
    connectionId: "ca_two",
    operation: "GMAIL_FETCH_EMAILS",
  });
});
