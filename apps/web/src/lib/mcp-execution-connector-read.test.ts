import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunToken } from "./auth/run-token.js";
import { reserveConnectorCall } from "./connector-usage";
import { connectorOwner } from "./managed-apps";
import {
  agentBridgeCallCount,
  callMcpExecutionTool,
  clearAgentBridgeCallCount,
  mcpExecutionTools,
} from "./mcp-execution.js";

vi.mock("./connector-usage", () => ({ reserveConnectorCall: vi.fn() }));

/**
 * connector_read (CONNECTOR-BINDING-DIAGNOSIS, Option A — ChatGPT
 * reply #49): the bridge tool that executes customer connector
 * reads inside Orba, against the connection the verified run
 * token's own user authorized. These tests implement the
 * diagnosis report's 8-case test plan plus the reply-#49
 * ambiguity refusal and the bridge's replay discipline. The
 * Composio transport is stubbed at fetch level exactly the way
 * managed-apps.test.ts and composio-pilot.test.ts stub it; the
 * list stub deliberately IGNORES the provider-side user_ids
 * filter and returns the whole "world", so the tenant filtering
 * under test is Orba's own (accounts()' per-row owner check),
 * not the stub's.
 */

const GITHUB_SLUG = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
const PLATFORM = { tenantId: "platform", userId: "platform", platform: true };
const CONVERSATION = "session_1760000000000";
const TENANT_A = { tenantId: "tenant-a", userId: "user-a" };
const TENANT_B = { tenantId: "tenant-b", userId: "user-b" };

interface AccountRow {
  id: string;
  user_id: string;
  status: string;
  toolkit: { slug: string };
  auth_config: { id: string; is_composio_managed?: boolean; is_disabled?: boolean };
  experimental?: { account_type?: string };
}

let root: string;
let savedStateDb: string | undefined;
let world: AccountRow[];
let listScript: AccountRow[][] | null;
let listCalls: number;
let executeCalls: Array<{ slug: string; body: Record<string, unknown> }>;
let infoSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

function githubRow(
  who: { tenantId: string; userId: string },
  id: string,
  overrides: Partial<AccountRow> = {},
): AccountRow {
  return {
    id,
    user_id: connectorOwner(who),
    status: "ACTIVE",
    toolkit: { slug: "github" },
    auth_config: { id: "ac_test" },
    ...overrides,
  };
}

function tokenFor(
  who: { tenantId: string; userId: string },
  runId: string,
  conversationId = CONVERSATION,
): string {
  const minted = createRunToken({ ...who, conversationId, runId });
  if (!minted) throw new Error("run token minting failed in test setup");
  return minted;
}

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

async function callConnector(
  who: { tenantId: string; userId: string },
  runId: string,
  args: Record<string, unknown>,
  internal?: { toolCallId?: string },
): Promise<ToolResult> {
  return (await callMcpExecutionTool(
    PLATFORM,
    "connector_read",
    { conversation_id: CONVERSATION, run_token: tokenFor(who, runId), ...args },
    internal,
  )) as ToolResult;
}

function callRead(
  who: { tenantId: string; userId: string },
  runId: string,
  extra: Record<string, unknown> = {},
  internal?: { toolCallId?: string },
): Promise<ToolResult> {
  return callConnector(who, runId, { action: "read", app: "github", ...extra }, internal);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orba-connector-read-"));
  savedStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(root, "state.db");
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  vi.stubEnv("ORBA_COMPOSIO_API_KEY", "test_key");
  vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", '{"github":"ac_test"}');
  vi.mocked(reserveConnectorCall).mockResolvedValue(async () => {});
  world = [];
  listScript = null;
  listCalls = 0;
  executeCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/connected_accounts")) {
        listCalls += 1;
        const items = listScript ? (listScript.shift() ?? []) : world;
        return Response.json({
          items,
          next_cursor: null,
          total_pages: 1,
          current_page: 1,
          total_items: items.length,
        });
      }
      if (url.pathname.includes("/execute/")) {
        const slug = decodeURIComponent(url.pathname.split("/execute/")[1] ?? "");
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        executeCalls.push({ slug, body });
        return Response.json({
          successful: true,
          data: { repositories: [{ name: "alpha" }, { name: "beta" }] },
        });
      }
      // tools.retrieve: the approved operation's spec.
      return Response.json({
        slug: GITHUB_SLUG,
        toolkit: { slug: "github" },
        description: "List repositories for the authenticated user",
        input_parameters: { type: "object", properties: { per_page: { type: "number" } } },
        version: "fixture-version",
      });
    }),
  );
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(reserveConnectorCall).mockReset();
  infoSpy.mockRestore();
  warnSpy.mockRestore();
  if (savedStateDb === undefined)
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = savedStateDb;
  await rm(root, { recursive: true, force: true });
});

describe("connector_read bridge tool (Option A)", () => {
  it("case 1: dispatch requires the platform connection and a verified run token, refusing before any provider call", async () => {
    world = [githubRow(TENANT_A, "ca_a")];
    // No token at all.
    const noToken = (await callMcpExecutionTool(PLATFORM, "connector_read", {
      conversation_id: CONVERSATION,
      action: "list",
    })) as ToolResult;
    expect(noToken.isError).toBe(true);
    expect(noToken.content[0].text).toContain("run_token");
    // A malformed token.
    const badToken = (await callMcpExecutionTool(PLATFORM, "connector_read", {
      conversation_id: CONVERSATION,
      action: "list",
      run_token: "orba_run_not-a-real-token",
    })) as ToolResult;
    expect(badToken.isError).toBe(true);
    // A valid token bound to a different conversation.
    const boundElsewhere = (await callMcpExecutionTool(PLATFORM, "connector_read", {
      conversation_id: CONVERSATION,
      action: "list",
      run_token: tokenFor(TENANT_A, "run_case1", "session_1760000000099"),
    })) as ToolResult;
    expect(boundElsewhere.isError).toBe(true);
    // A direct user-key scope (no platform connection, no token)
    // is refused: identity comes exclusively from the run token.
    const direct = (await callMcpExecutionTool(
      { tenantId: TENANT_A.tenantId, userId: TENANT_A.userId },
      "connector_read",
      { conversation_id: CONVERSATION, action: "list" },
    )) as ToolResult;
    expect(direct.isError).toBe(true);
    expect(direct.content[0].text).toContain("platform connection");
    // None of the refusals touched the provider.
    expect(listCalls).toBe(0);
    expect(executeCalls).toHaveLength(0);
    // The valid-token list call succeeds and reports the registry.
    const listed = await callConnector(TENANT_A, "run_case1", { action: "list" });
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(listed.content[0].text)).toEqual({
      connectedApps: [{ app: "github", operation: GITHUB_SLUG }],
    });
  });

  it("schema: the model-facing tool offers no tenant, user or connection input", () => {
    const tool = mcpExecutionTools(PLATFORM).find(
      (entry) => (entry as { name?: string }).name === "connector_read",
    ) as { inputSchema: { properties: Record<string, unknown>; required: string[] } };
    expect(tool).toBeDefined();
    expect(Object.keys(tool.inputSchema.properties)).not.toContain("tenant_id");
    expect(Object.keys(tool.inputSchema.properties)).not.toContain("user_id");
    expect(Object.keys(tool.inputSchema.properties)).not.toContain("connection_id");
    expect(Object.keys(tool.inputSchema.properties)).not.toContain("connected_account_id");
    expect(tool.inputSchema.required).toContain("action");
  });

  it("case 2: resolution executes against the acting user's own active account", async () => {
    world = [githubRow(TENANT_A, "ca_a")];
    const result = await callRead(TENANT_A, "run_case2");
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("alpha");
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0].slug).toBe(GITHUB_SLUG);
    expect(executeCalls[0].body).toEqual(
      expect.objectContaining({
        user_id: connectorOwner(TENANT_A),
        connected_account_id: "ca_a",
        version: "fixture-version",
      }),
    );
  });

  it("case 3 (mandatory): cross-tenant refusal — another tenant's connection is never executed through", async () => {
    // The provider listing returns tenant B's row even when the
    // call is tenant A's (the stub ignores the provider-side
    // filter): Orba's own per-row owner check must exclude it.
    world = [githubRow(TENANT_B, "ca_b")];
    const refused = await callRead(TENANT_A, "run_case3");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("not connected for this user");
    expect(executeCalls).toHaveLength(0);
    // The same world serves tenant B — the refusal above is
    // ownership, not absence.
    const served = await callRead(TENANT_B, "run_case3");
    expect(served.isError).toBeUndefined();
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0].body.connected_account_id).toBe("ca_b");
  });

  it("case 4: revocation is immediate — the next call refuses, and a revoke between listing and execution refuses", async () => {
    world = [githubRow(TENANT_A, "ca_a")];
    const first = await callRead(TENANT_A, "run_case4");
    expect(first.isError).toBeUndefined();
    expect(executeCalls).toHaveLength(1);
    // Disconnected: the very next call re-lists and refuses.
    world = [];
    const after = await callRead(TENANT_A, "run_case4");
    expect(after.isError).toBe(true);
    expect(after.content[0].text).toContain("not connected for this user");
    expect(executeCalls).toHaveLength(1);
    // Revoked between this dispatch's listing and the substrate's
    // execution-time re-validation: the pinned grant refuses
    // instead of executing.
    listScript = [[githubRow(TENANT_A, "ca_a")], []];
    const midFlight = await callRead(TENANT_A, "run_case4");
    expect(midFlight.isError).toBe(true);
    expect(midFlight.content[0].text).toContain("not available for this user");
    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(executeCalls).toHaveLength(1);
  });

  it("case 5: Entry 1 preservation — a write-shaped configured operation never becomes the read, and a publish operation is unreachable", async () => {
    vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", '{"github":"GITHUB_CREATE_ISSUE"}');
    world = [githubRow(TENANT_A, "ca_a")];
    const result = await callRead(TENANT_A, "run_case5");
    expect(result.isError).toBeUndefined();
    // The classifier refused the write-shaped configuration and
    // the built-in approved read stayed in effect.
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0].slug).toBe(GITHUB_SLUG);
    expect(warnSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "GITHUB_CREATE_ISSUE",
    );
    // A publish-registered operation named by the caller refuses.
    const publish = await callRead(TENANT_A, "run_case5", {
      operation: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH",
    });
    expect(publish.isError).toBe(true);
    expect(publish.content[0].text).toContain("not the approved read operation");
    expect(executeCalls).toHaveLength(1);
  });

  it("case 6: operation pinning — the caller cannot inject an operation; describe returns only the approved spec", async () => {
    world = [githubRow(TENANT_A, "ca_a")];
    const injected = await callRead(TENANT_A, "run_case6", {
      operation: "GITHUB_LIST_PULL_REQUESTS",
    });
    expect(injected.isError).toBe(true);
    expect(injected.content[0].text).toContain("not the approved read operation");
    expect(executeCalls).toHaveLength(0);
    // Naming the approved operation itself is accepted.
    const named = await callRead(TENANT_A, "run_case6", { operation: GITHUB_SLUG });
    expect(named.isError).toBeUndefined();
    expect(executeCalls).toHaveLength(1);
    // Describe returns the approved operation's spec and never
    // executes or reserves usage.
    vi.mocked(reserveConnectorCall).mockClear();
    const described = await callConnector(TENANT_A, "run_case6", {
      action: "describe",
      app: "github",
    });
    expect(described.isError).toBeUndefined();
    const parsed = JSON.parse(described.content[0].text) as {
      operation: string;
      parameters: unknown;
    };
    expect(parsed.operation).toBe(GITHUB_SLUG);
    expect(parsed.parameters).toEqual({
      type: "object",
      properties: { per_page: { type: "number" } },
    });
    expect(executeCalls).toHaveLength(1);
    expect(reserveConnectorCall).not.toHaveBeenCalled();
  });

  it("case 7: caller attribution — agent dispatches count exactly once, refusals before verification never count", async () => {
    const runId = "run_case7";
    clearAgentBridgeCallCount(runId);
    world = [githubRow(TENANT_A, "ca_a")];
    await callRead(TENANT_A, runId);
    await callConnector(TENANT_A, runId, { action: "list" });
    expect(agentBridgeCallCount(runId)).toBe(2);
    expect(
      infoSpy.mock.calls
        .map((call) => String(call[0]))
        .some((line) => line.includes("tool=connector_read") && line.includes("caller=agent")),
    ).toBe(true);
    // A platform call without a token is refused in the preamble,
    // before attribution: it cannot add to any run's count.
    const rejectedRun = "run_case7_rejected";
    clearAgentBridgeCallCount(rejectedRun);
    await callMcpExecutionTool(PLATFORM, "connector_read", {
      conversation_id: CONVERSATION,
      action: "list",
    });
    expect(agentBridgeCallCount(rejectedRun)).toBe(0);
  });

  it("case 8: pilot and config gates unchanged — config mismatch and non-pilot managed accounts are refused", async () => {
    // Operator-config mismatch: the row's auth config is not the
    // configured one.
    world = [githubRow(TENANT_A, "ca_a", { auth_config: { id: "ac_other" } })];
    const mismatch = await callRead(TENANT_A, "run_case8");
    expect(mismatch.isError).toBe(true);
    expect(executeCalls).toHaveLength(0);
    // Non-pilot tenant, Composio-managed account, no operator
    // config: refused exactly as the native path refuses it.
    vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", "");
    vi.stubEnv("ORBA_COMPOSIO_PILOT_TENANTS", "");
    world = [
      githubRow(TENANT_A, "ca_managed", {
        auth_config: { id: "ac_managed", is_composio_managed: true },
      }),
    ];
    const outsidePilot = await callRead(TENANT_A, "run_case8");
    expect(outsidePilot.isError).toBe(true);
    expect(executeCalls).toHaveLength(0);
    // The same account is admitted once the tenant is in the
    // pilot — the gate is the pilot list, not the account shape.
    vi.stubEnv("ORBA_COMPOSIO_PILOT_TENANTS", TENANT_A.tenantId);
    const inPilot = await callRead(TENANT_A, "run_case8");
    expect(inPilot.isError).toBeUndefined();
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0].body.connected_account_id).toBe("ca_managed");
  });

  it("reply #49: ambiguity — multiple eligible connections refuse by name instead of a silent choice", async () => {
    world = [githubRow(TENANT_A, "ca_a1"), githubRow(TENANT_A, "ca_a2")];
    const result = await callRead(TENANT_A, "run_ambiguity");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("connector_ambiguous_connection");
    expect(executeCalls).toHaveLength(0);
    // Listing still reports the app (once) — discovery is not
    // blocked by the execution-time ambiguity.
    const listed = await callConnector(TENANT_A, "run_ambiguity", { action: "list" });
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(listed.content[0].text).connectedApps).toEqual([
      { app: "github", operation: GITHUB_SLUG },
    ]);
  });

  it("replay: an identical retry with the same tool-call id replays the recorded outcome without re-executing", async () => {
    world = [githubRow(TENANT_A, "ca_a")];
    const first = await callRead(TENANT_A, "run_replay", {}, { toolCallId: "tc-connector-1" });
    expect(first.isError).toBeUndefined();
    expect(executeCalls).toHaveLength(1);
    const retry = await callRead(TENANT_A, "run_replay", {}, { toolCallId: "tc-connector-1" });
    expect(retry.content[0].text).toBe(first.content[0].text);
    expect(executeCalls).toHaveLength(1);
    // The same invocation id on a DIFFERENT operation (different
    // parameters) misses on the canonical digest and executes.
    const different = await callRead(
      TENANT_A,
      "run_replay",
      { parameters: { per_page: 5 } },
      { toolCallId: "tc-connector-1" },
    );
    expect(different.isError).toBeUndefined();
    expect(executeCalls).toHaveLength(2);
  });
});
