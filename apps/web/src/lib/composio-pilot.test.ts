import { afterEach, expect, it, vi } from "vitest";
import { reserveConnectorCall } from "./connector-usage";
import { appIdForToolkit, connectorOwner, managedApps } from "./managed-apps";
vi.mock("./connector-usage", () => ({ reserveConnectorCall: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("reserves usage and pins a managed tool call to the current owner's private account", async () => {
  const who = { tenantId: "pilot-tenant", userId: "a" };
  const owner = connectorOwner(who);
  const slug = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
  const finish = vi.fn(async () => {});
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "managed-fixture-test-key");
  vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", "{}");
  vi.stubEnv("ORBA_COMPOSIO_PILOT_TENANTS", who.tenantId);
  vi.mocked(reserveConnectorCall)
    .mockRejectedValueOnce(new Error("Daily limit"))
    .mockResolvedValueOnce(finish);
  const account = {
    id: "ca_owned",
    user_id: owner,
    status: "ACTIVE",
    toolkit: { slug: "github" },
    auth_config: { id: "ac_managed", is_composio_managed: true, is_disabled: false },
  };
  const execute = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/connected_accounts")) {
        return Response.json({
          items: [
            { ...account, id: "ca_other", user_id: connectorOwner({ ...who, userId: "b" }) },
            { ...account, id: "ca_shared", experimental: { account_type: "SHARED" } },
            account,
          ],
          next_cursor: null,
          total_items: 3,
          total_pages: 1,
          current_page: 1,
        });
      }
      if (url.pathname.includes("/execute/")) {
        execute(JSON.parse(init?.body as string));
        return Response.json({ successful: true, data: { repositories: [] } });
      }
      return Response.json({
        slug,
        toolkit: { slug: "github" },
        description: "List repositories",
        input_parameters: { type: "object" },
        version: "fixture-version",
      });
    }),
  );
  const service = managedApps()!;
  expect(service.canConnect(who, "github")).toBe(true);
  expect(service.canConnect({ ...who, tenantId: "outside" }, "github")).toBe(false);
  vi.stubEnv(
    "ORBA_COMPOSIO_APPROVED_READS",
    '{"example_toolkit":"EXAMPLE_TOOLKIT_LIST_ITEMS","googledrive":"GOOGLEDRIVE_LIST_FILES","gmail":"GMAIL_FETCH_EMAILS"}',
  );
  const expanded = managedApps()!;
  expect(expanded.canConnect(who, "example_toolkit")).toBe(true);
  expect(expanded.canConnect(who, "example_toolkit", false)).toBe(false);
  expect(expanded.canConnect({ ...who, tenantId: "outside" }, "example_toolkit")).toBe(false);
  expect(appIdForToolkit("googledrive")).toBe("google_drive");
  expect(expanded.canConnect(who, "google_drive")).toBe(true);
  expect(expanded.canConnect(who, "gmail")).toBe(true);
  await expect(
    service.read(who, "github", {}, false, {
      id: "job",
      connectionId: "ca_other",
      operation: slug,
    }),
  ).rejects.toThrow("No approved active connection");
  await expect(
    service.read(who, "github", {}, false, {
      id: "job",
      connectionId: "ca_owned",
      operation: "GITHUB_UNAPPROVED_OPERATION",
    }),
  ).rejects.toThrow("No approved active connection");
  expect(reserveConnectorCall).not.toHaveBeenCalled();
  await expect(service.read(who, "github", {}, false)).rejects.toThrow("Daily limit");
  expect(execute).not.toHaveBeenCalled();
  await expect(service.read(who, "github", {}, false)).resolves.toEqual({ repositories: [] });
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({
      user_id: owner,
      connected_account_id: "ca_owned",
      version: "fixture-version",
    }),
  );
  expect(finish).toHaveBeenCalledWith("succeeded");
  vi.mocked(reserveConnectorCall).mockResolvedValueOnce(finish);
  await service.read(who, "github", {}, false, {
    id: "job",
    connectionId: "ca_owned",
    operation: slug,
  });
  expect(reserveConnectorCall).toHaveBeenLastCalledWith(owner, "github", slug, "job");
});
