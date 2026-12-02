import { afterEach, expect, it, vi } from "vitest";
import { runNextConnectorJob } from "./connector-jobs";
import { ConnectorAuthorizationRequired, connectorOwner, managedApps } from "./managed-apps";
import { connectorDataClient } from "./supabase/server";

vi.mock("./managed-apps", async (original) => ({
  ...(await original<typeof import("./managed-apps")>()),
  managedApps: vi.fn(),
}));
vi.mock("./supabase/server", () => ({
  connectorDataClient: vi.fn(),
  supabaseAdminClient: vi.fn(() => {
    throw new Error("The isolated staging worker must not use a live service-role key.");
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("executes only the pinned read and stops on a revoked connection or forged job owner", async () => {
  const userId = "eb9da3af-5b34-4c4e-b77c-daebe6f2d89b";
  const owner = { tenantId: userId, userId };
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", userId);
  vi.stubEnv("ORBA_STAGE_PRO_ACCESS_UNTIL", "2099-01-01");
  const job = {
    id: "job",
    user_id: userId,
    owner_key: connectorOwner(owner),
    app: "github",
    operation: "GITHUB_READ",
    connection_id: "ca_bound",
    arguments: {},
    claim_id: "claim",
  };
  const filters: Record<string, string> = {};
  const query = {
    update: vi.fn(() => query),
    eq: (field: string, value: string) => {
      filters[field] = value;
      return query;
    },
    error: null,
  };
  vi.mocked(connectorDataClient).mockReturnValue({
    rpc: vi.fn(async () => ({ data: [job], error: null })),
    from: () => query,
  } as unknown as ReturnType<typeof connectorDataClient>);
  const read = vi.fn(async () => ({ rows: [] }));
  vi.mocked(managedApps).mockReturnValue({ read } as unknown as ReturnType<typeof managedApps>);

  await runNextConnectorJob();
  expect(read).toHaveBeenCalledWith(owner, "github", {}, false, {
    id: job.id,
    connectionId: job.connection_id,
    operation: job.operation,
  });
  expect(query.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "completed" }));
  expect(filters).toMatchObject({ owner_key: job.owner_key, claim_id: job.claim_id });

  read.mockRejectedValueOnce(new ConnectorAuthorizationRequired());
  await runNextConnectorJob();
  expect(query.update).toHaveBeenLastCalledWith(
    expect.objectContaining({ status: "authorization_required" }),
  );
  expect(read).toHaveBeenCalledTimes(2);

  job.owner_key = "f".repeat(64);
  await runNextConnectorJob();
  expect(read).toHaveBeenCalledTimes(2);
  expect(query.update).toHaveBeenLastCalledWith(
    expect.objectContaining({ status: "authorization_required" }),
  );
});
