import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/managed-apps", () => ({
  managedApps: () => undefined,
  connectedAppTool: () => ({}),
}));
vi.mock("@/lib/mcp-hub/runtime", () => ({
  getWebHubRuntime: () => ({ hub: { list: () => [], toolsFor: () => [] } }),
}));

import type { CallerIdentity } from "@orbaagent/shared";
import type { MethodCandidate, MethodSource } from "./capability-methods/method-source";
import { listRouterDecisions } from "./capability-router-store";
import { type ChatPluginRouteContext, routeChatPluginSelection } from "./chat-plugins";
import { getChatRunStore } from "./chat-runs";
import { listPermissionRequests, setToolPolicy } from "./permissions-store";
import { listCapabilityGaps, skillsDatabasePath } from "./personal-skills";

/**
 * Core engine F1 caller wiring (CORE-ENGINE-DESIGN.md §1.2,
 * slice 3): chat tool selection passes through `routeOperation`.
 * The pins:
 * - a denied operation loses its grant at selection time: the
 *   tool is never attached, and NO permission card is issued;
 * - an operation the router has no candidates for (and every
 *   non-denied outcome) falls through byte-identically — the
 *   existing selection, shapes and gates are untouched.
 */

const tenantId = "tenant-plugins";
let dir: string;
let previousStateDb: string | undefined;
let previousRunsDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-chat-plugins-routing-"));
  previousStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  previousRunsDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "chat-runs.sqlite");
  if (!getChatRunStore()) throw new Error("chat run store unavailable in test setup");
});

afterAll(() => {
  if (previousStateDb === undefined)
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousStateDb;
  if (previousRunsDb === undefined) Reflect.deleteProperty(process.env, "ORBA_CHAT_RUNS_DB_FILE");
  else process.env.ORBA_CHAT_RUNS_DB_FILE = previousRunsDb;
  rmSync(dir, { recursive: true, force: true });
});

function identityFor(userId: string): CallerIdentity {
  return { authenticated: true, tenantId, userId } as CallerIdentity;
}

type SelectionFixture = ReturnType<typeof import("./chat-plugins").selectChatPluginGrants>;
type HubToolFixture = NonNullable<SelectionFixture>["servers"][number]["tools"][number];

function selection(): NonNullable<SelectionFixture> {
  return {
    apps: [{ id: "app:abc", name: "Gmail", app: "gmail", connectionId: "conn-1" }],
    servers: [
      {
        id: "mcp:hub-1",
        name: "mcp.example.com",
        tools: [
          { definition: { name: "ok_tool" } } as unknown as HubToolFixture,
          { definition: { name: "danger_tool" } } as unknown as HubToolFixture,
        ],
      },
    ],
  };
}

function context(sources: MethodSource[]): ChatPluginRouteContext {
  return { conversationId: "session_plugins", runId: "run_plugins", profile: "max", sources };
}

function source(candidates: (intentTool: string | undefined) => MethodCandidate[]): MethodSource {
  return {
    rung: 2,
    enumerate: async (req) => candidates(req.intent.tool),
  };
}

const availableConnector: MethodSource = source((tool) =>
  tool === "read_connected_app"
    ? [
        {
          rung: 1,
          provider: "connector",
          methodId: "connector:gmail:gmail_fetch_emails",
          label: "Gmail",
          status: "available",
          tool: "read_connected_app",
        },
      ]
    : [],
);

describe("chat tool selection through the capability router", () => {
  it("a standing deny on the connector read tool removes the app grant — no tool, no card", async () => {
    const identity = identityFor("deny-app-user");
    setToolPolicy({ tenantId, userId: identity.userId }, "read_connected_app", "deny");
    try {
      const result = await routeChatPluginSelection(
        identity,
        selection(),
        context([availableConnector]),
      );
      expect(result.apps).toEqual([]);
      // The server grants were not the denied operation: untouched.
      expect(result.servers).toEqual(selection().servers);
      // No permission request (card) was created for the denied
      // operation at selection time.
      expect(listPermissionRequests({ tenantId, userId: identity.userId })).toEqual([]);
      // And the denial is in the router decision journal.
      const decisions = listRouterDecisions({ tenantId, userId: identity.userId });
      expect(decisions.some((entry) => entry.outcome === "denied")).toBe(true);
    } finally {
      setToolPolicy({ tenantId, userId: identity.userId }, "read_connected_app", null);
    }
  });

  it("a candidate-scoped denial removes only that hub tool; the server and its other tool survive", async () => {
    const identity = identityFor("deny-tool-user");
    const hubSource = source((tool) => {
      if (tool === "danger_tool") {
        return [
          {
            rung: 2,
            provider: "mcp",
            methodId: "mcp:hub-1:danger_tool",
            label: "danger_tool",
            status: "unavailable",
            tool: "danger_tool",
            denial: {
              scope: "candidate",
              filter: "tool_disabled",
              reason: "this tool is disabled on its connection",
            },
          },
        ];
      }
      if (tool === "ok_tool") {
        return [
          {
            rung: 2,
            provider: "mcp",
            methodId: "mcp:hub-1:ok_tool",
            label: "ok_tool",
            status: "available",
            tool: "ok_tool",
          },
        ];
      }
      return [];
    });
    const result = await routeChatPluginSelection(identity, selection(), context([hubSource]));
    expect(result.apps).toEqual(selection().apps);
    expect(result.servers).toHaveLength(1);
    expect(result.servers[0].tools).toEqual([{ definition: { name: "ok_tool" } }]);
    expect(listPermissionRequests({ tenantId, userId: identity.userId })).toEqual([]);
  });

  it("operations the router has no candidates for fall through byte-identically", async () => {
    const identity = identityFor("unrouted-user");
    const noCandidates: MethodSource = source(() => []);
    const input = selection();
    const result = await routeChatPluginSelection(identity, input, context([noCandidates]));
    expect(result).toEqual(input);
  });

  it("a needs_authorization outcome keeps the grant — the substrates' own gates still decide", async () => {
    const identity = identityFor("needs-auth-user");
    const approvalSource = source((tool) =>
      tool === "read_connected_app"
        ? [
            {
              rung: 1,
              provider: "connector",
              methodId: "connector:gmail:gmail_fetch_emails",
              label: "Gmail",
              status: "not_connected",
              tool: "read_connected_app",
            },
          ]
        : [],
    );
    const result = await routeChatPluginSelection(identity, selection(), context([approvalSource]));
    expect(result.apps).toEqual(selection().apps);
  });

  it("unauthenticated identities are never routed", async () => {
    const identity = { authenticated: false, tenantId, userId: "anon" } as CallerIdentity;
    const input = selection();
    const result = await routeChatPluginSelection(identity, input, context([availableConnector]));
    expect(result).toBe(input);
  });

  it("an unavailable outcome records a capability gap for the skills loop; the selection is unchanged", async () => {
    const identity = identityFor("gap-user");
    const noCandidates: MethodSource = source(() => []);
    const input = selection();
    const result = await routeChatPluginSelection(identity, input, context([noCandidates]));
    // The fall-through is exactly as before the wiring existed.
    expect(result).toEqual(input);
    // And the gap is on the skills registry, keyed to this run
    // and conversation, for the capability no rung could serve.
    const file = skillsDatabasePath();
    expect(file).toBeDefined();
    const gaps = listCapabilityGaps(file!, { tenant: tenantId, user: identity.userId });
    const gap = gaps.find((entry) => entry.capability === "connector:gmail");
    expect(gap).toBeDefined();
    expect(gap!.conversationId).toBe("session_plugins");
    expect(gap!.runId).toBe("run_plugins");
    expect(gap!.status).toBe("open");
  });

  it("a denied outcome records NO capability gap for the denied operation", async () => {
    const identity = identityFor("gap-deny-user");
    setToolPolicy({ tenantId, userId: identity.userId }, "read_connected_app", "deny");
    try {
      const result = await routeChatPluginSelection(
        identity,
        selection(),
        context([availableConnector]),
      );
      expect(result.apps).toEqual([]);
      const file = skillsDatabasePath();
      expect(file).toBeDefined();
      const gaps = listCapabilityGaps(file!, { tenant: tenantId, user: identity.userId });
      // The denied connector read opened no gap: a skill must
      // never be created to circumvent a denial. (The hub tools
      // in the same selection were merely unrouted, so their
      // gaps are a different matter and not asserted here.)
      expect(gaps.some((entry) => entry.capability === "connector:gmail")).toBe(false);
    } finally {
      setToolPolicy({ tenantId, userId: identity.userId }, "read_connected_app", null);
    }
  });
});
