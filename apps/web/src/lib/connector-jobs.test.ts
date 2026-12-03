import { afterEach, expect, it, vi } from "vitest";
import { runNextConnectorJob } from "./connector-jobs";
import { ConnectorAuthorizationRequired, connectorOwner, managedApps } from "./managed-apps";
import { getWebHubRuntime } from "./mcp-hub/runtime";
import { connectorDataClient } from "./supabase/server";

vi.mock("./managed-apps", async (original) => ({
  ...(await original<typeof import("./managed-apps")>()),
  managedApps: vi.fn(),
}));
vi.mock("./mcp-hub/runtime", () => ({ getWebHubRuntime: vi.fn() }));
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

it("revalidates an approved external MCP tool when a persistent job dispatches", async () => {
  const userId = "eb9da3af-5b34-4c4e-b77c-daebe6f2d89b";
  const owner = { tenantId: userId, userId };
  const endpoint = "https://mcp.deepwiki.com/mcp";
  const tool = "read_wiki_structure";
  const digest = "a".repeat(64);
  vi.stubEnv("ORBA_PRIVATE_STAGE_USER_ID", userId);
  vi.stubEnv("ORBA_STAGE_PRO_ACCESS_UNTIL", "2099-01-01");
  vi.stubEnv("ORBA_MCP_HUB_ENABLED", "true");
  vi.stubEnv("ORBA_MCP_BACKGROUND_READS", JSON.stringify({ [endpoint]: [tool] }));
  const job = {
    id: "job",
    user_id: userId,
    owner_key: connectorOwner(owner),
    app: "__orba_external_mcp",
    operation: JSON.stringify([tool, digest, endpoint]),
    connection_id: "connection",
    arguments: { repoName: "OpenHands/OpenHands" },
    claim_id: "claim",
  };
  const row = {
    id: "connection",
    endpoint,
    enabled: true,
    disconnected: false,
    scope: "personal",
    agents: ["orba-background-mcp"],
    tools: [{ name: tool }],
    approvals: { [tool]: { digest, cost: "non-billable" } },
    disabledTools: [] as string[],
  };
  const invoke = vi.fn(async () => ({ executionId: "execution", result: { content: [] } }));
  vi.mocked(getWebHubRuntime).mockReturnValue({
    hub: { list: vi.fn(() => [row]), invoke },
  } as unknown as ReturnType<typeof getWebHubRuntime>);
  const query = { update: vi.fn(() => query), eq: () => query, error: null };
  vi.mocked(connectorDataClient).mockReturnValue({
    rpc: vi.fn(async () => ({ data: [job], error: null })),
    from: () => query,
  } as unknown as ReturnType<typeof connectorDataClient>);

  await runNextConnectorJob();
  expect(invoke).toHaveBeenCalledWith(
    { ...owner, agentId: "orba-background-mcp", agentRunId: job.id },
    job.connection_id,
    tool,
    job.arguments,
    digest,
    job.id,
  );
  expect(query.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "completed" }));
  row.disabledTools.push(tool);
  await runNextConnectorJob();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(query.update).toHaveBeenLastCalledWith(
    expect.objectContaining({ status: "authorization_required" }),
  );
});
