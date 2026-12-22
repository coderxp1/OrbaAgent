import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ComposioManagedAppsMethodSource } from "./capability-methods/composio-managed-apps";
import type {
  MethodCandidate,
  MethodRung,
  MethodSource,
  OperationIntent,
  RouteRequest,
} from "./capability-methods/method-source";
import {
  reevaluateRouteCheckpoint,
  routeOperation,
  routeReevaluationForRecord,
} from "./capability-router";
import { getRouteCheckpointByCard, listRouterDecisions } from "./capability-router-store";
import { type ChatRunStore, getChatRunStore } from "./chat-runs";
import { connectorOwner } from "./managed-apps";
import { type PermissionResumptionDeps, dispatchPermissionRequest } from "./permission-resumption";
import {
  createPermissionRequest,
  createTaskGrant,
  decidePermissionRequest,
  getPermissionRequest,
  listPermissionRequests,
  permissionSummaryHash,
  setToolPolicy,
} from "./permissions-store";

/**
 * Core engine F1 (CORE-ENGINE-DESIGN.md §1): the capability
 * router. The load-bearing rules under test:
 * - denied means denied: a denied operation ends the route with
 *   no card and no method switch (§1.4);
 * - ranking is rung order first, recorded reliability second,
 *   and an authorizable top choice is not silently dropped for
 *   a weaker rung (§1.3);
 * - every outcome — routed, denied, unavailable — is journaled
 *   with its candidates and filters (§1.6);
 * - a card's route checkpoint re-enters the router on approval:
 *   resumption re-evaluates and never blindly executes (§1.5).
 */

const tenantId = "tenant-r";
const conversationId = "session_1796999000002";

let dir: string;
let previousStateDb: string | undefined;
let previousRunsDb: string | undefined;
let runs: ChatRunStore;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-capability-router-"));
  previousStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  previousRunsDb = process.env.ORBA_CHAT_RUNS_DB_FILE;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "chat-runs.sqlite");
  const store = getChatRunStore();
  if (!store) throw new Error("chat run store unavailable in test setup");
  runs = store;
});

afterAll(() => {
  if (previousStateDb === undefined)
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousStateDb;
  if (previousRunsDb === undefined) Reflect.deleteProperty(process.env, "ORBA_CHAT_RUNS_DB_FILE");
  else process.env.ORBA_CHAT_RUNS_DB_FILE = previousRunsDb;
  rmSync(dir, { recursive: true, force: true });
});

function cand(partial: Partial<MethodCandidate> & { methodId: string }): MethodCandidate {
  return {
    rung: 2,
    provider: "mcp",
    label: partial.methodId,
    status: "available",
    reliability: 0.5,
    ...partial,
  };
}

function fakeSource(rung: MethodRung, candidates: MethodCandidate[]): MethodSource {
  return { rung, enumerate: async () => candidates };
}

function makeRequest(
  userId: string,
  partial: Partial<OperationIntent> = {},
  runId?: string,
): RouteRequest {
  const tool = partial.tool ?? "project_run_command";
  const summary = partial.summary ?? "rm -rf build";
  return {
    identity: { tenantId, userId },
    conversationId,
    runId,
    profile: "max",
    intent: {
      operationClass: "execute",
      costClass: "non-billable",
      location: "cloud",
      ...partial,
      tool,
      summary,
      summaryHash: partial.summaryHash ?? permissionSummaryHash(tool, summary),
    },
  };
}

describe("capability router: denied means denied", () => {
  it("a decided denial ends the route: no card, no second method", async () => {
    const userId = "denied-user";
    const identity = { tenantId, userId };
    const row = createPermissionRequest({
      id: "perm_router_denied",
      identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf vault",
    });
    decidePermissionRequest(identity, row.id, "deny_once");
    const before = listPermissionRequests(identity, { conversationId, limit: 100 }).length;

    const outcome = await routeOperation(makeRequest(userId, { summary: "rm -rf vault" }), {
      sources: [
        fakeSource(1, [
          cand({ methodId: "connector:gmail:fetch", rung: 1, provider: "connector" }),
        ]),
        fakeSource(2, [
          cand({ methodId: "bridge:project_run_command", tool: "project_run_command" }),
        ]),
      ],
    });

    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.filters).toContain("denied_operation");
    // No card was issued for the denied operation, through any method.
    expect(listPermissionRequests(identity, { conversationId, limit: 100 }).length).toBe(before);
  });

  it("a standing deny on the intent's tool ends the route", async () => {
    const userId = "standing-deny-user";
    const identity = { tenantId, userId };
    setToolPolicy(identity, "project_run_command", "deny");
    try {
      const outcome = await routeOperation(makeRequest(userId), {
        sources: [
          fakeSource(2, [
            cand({ methodId: "bridge:project_run_command", tool: "project_run_command" }),
          ]),
        ],
      });
      expect(outcome.outcome).toBe("denied");
      if (outcome.outcome === "denied") expect(outcome.filters).toContain("standing_deny");
    } finally {
      setToolPolicy(identity, "project_run_command", null);
    }
  });

  it("a task deny grant for the run ends the route", async () => {
    const userId = "task-deny-user";
    const identity = { tenantId, userId };
    runs.start({
      runId: "run_router_deny",
      traceId: "trace-router-deny",
      conversationId,
      ...identity,
    });
    createTaskGrant(identity, {
      conversationId,
      runId: "run_router_deny",
      tool: "project_run_command",
      mode: "deny",
    });
    const outcome = await routeOperation(makeRequest(userId, {}, "run_router_deny"), {
      sources: [
        fakeSource(2, [
          cand({ methodId: "bridge:project_run_command", tool: "project_run_command" }),
        ]),
      ],
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.filters).toContain("task_deny_grant");
    runs.finish("run_router_deny", "completed");
  });

  it("a connection-level denial of the operation ends the route, no fall-through", async () => {
    const outcome = await routeOperation(makeRequest("connection-deny-user"), {
      sources: [
        fakeSource(1, [
          cand({
            methodId: "connector:instagram:publish",
            rung: 1,
            provider: "connector",
            status: "unavailable",
            denial: {
              scope: "operation",
              filter: "connection_denied",
              reason: "the user revoked this connection for this operation",
            },
          }),
        ]),
        fakeSource(2, [
          cand({ methodId: "bridge:project_run_command", tool: "project_run_command" }),
        ]),
      ],
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.filters).toContain("connection_denied");
  });

  it("a candidate-scoped denial removes only that method", async () => {
    const outcome = await routeOperation(makeRequest("candidate-deny-user"), {
      sources: [
        fakeSource(1, [
          cand({
            methodId: "mcp:revoked:search",
            rung: 1,
            provider: "connector",
            status: "unavailable",
            denial: {
              scope: "candidate",
              filter: "connection_denied",
              reason: "the user disconnected this connection",
            },
          }),
        ]),
        fakeSource(2, [
          cand({ methodId: "bridge:project_run_command", tool: "project_run_command" }),
        ]),
      ],
    });
    expect(outcome.outcome).toBe("routed");
    if (outcome.outcome === "routed") {
      expect(outcome.candidate.methodId).toBe("bridge:project_run_command");
      expect(outcome.filters).toContain("connection_denied");
    }
  });
});

describe("capability router: ranking", () => {
  it("rung order beats reliability; reliability breaks ties within a rung", async () => {
    const lowRungHighReliability = await routeOperation(makeRequest("rank-user-a"), {
      sources: [
        fakeSource(1, [
          cand({ methodId: "connector:a:weak", rung: 1, provider: "connector", reliability: 0.1 }),
          cand({
            methodId: "connector:a:strong",
            rung: 1,
            provider: "connector",
            reliability: 0.9,
          }),
          cand({ methodId: "bridge:perfect", rung: 2, reliability: 1 }),
        ]),
      ],
    });
    expect(lowRungHighReliability.outcome).toBe("routed");
    if (lowRungHighReliability.outcome === "routed") {
      expect(lowRungHighReliability.candidate.methodId).toBe("connector:a:strong");
    }

    const rungBeatsReliability = await routeOperation(makeRequest("rank-user-b"), {
      sources: [
        fakeSource(1, [
          cand({ methodId: "connector:a:weak", rung: 1, provider: "connector", reliability: 0.1 }),
          cand({ methodId: "bridge:perfect", rung: 2, reliability: 1 }),
        ]),
      ],
    });
    expect(rungBeatsReliability.outcome).toBe("routed");
    if (rungBeatsReliability.outcome === "routed") {
      expect(rungBeatsReliability.candidate.methodId).toBe("connector:a:weak");
    }
  });

  it("an authorizable top choice is not dropped for a weaker rung", async () => {
    const outcome = await routeOperation(makeRequest("rank-user-c"), {
      sources: [
        fakeSource(1, [
          cand({
            methodId: "connector:gmail:gmail_fetch_emails",
            rung: 1,
            provider: "connector",
            status: "not_connected",
            reliability: 0.9,
          }),
        ]),
        fakeSource(2, [cand({ methodId: "bridge:project_run_command", reliability: 0.5 })]),
      ],
    });
    expect(outcome.outcome).toBe("needs_authorization");
    if (outcome.outcome === "needs_authorization") {
      expect(outcome.candidate.methodId).toBe("connector:gmail:gmail_fetch_emails");
      expect(outcome.card.kind).toBe("connection");
    }
  });
});

describe("capability router: journal", () => {
  it("records routed, denied and unavailable outcomes with candidates and filters", async () => {
    const userId = "journal-user";
    const identity = { tenantId, userId };
    const row = createPermissionRequest({
      id: "perm_router_journal_denied",
      identity,
      conversationId,
      tool: "project_run_command",
      summary: "rm -rf journal-vault",
    });
    decidePermissionRequest(identity, row.id, "deny_once");

    await routeOperation(makeRequest(userId, { summary: "ls -la" }), {
      sources: [fakeSource(2, [cand({ methodId: "bridge:project_run_command" })])],
    });
    await routeOperation(makeRequest(userId, { summary: "rm -rf journal-vault" }), {
      sources: [fakeSource(2, [cand({ methodId: "bridge:project_run_command" })])],
    });
    const throwing: MethodSource = {
      rung: 4,
      enumerate: async () => {
        throw new Error("browser source exploded");
      },
    };
    const unavailable = await routeOperation(makeRequest(userId, { summary: "make a sandwich" }), {
      sources: [throwing],
    });
    expect(unavailable.outcome).toBe("unavailable");

    const records = listRouterDecisions(identity, { conversationId });
    expect(records.map((record) => record.outcome)).toEqual(["routed", "denied", "unavailable"]);
    expect(records[0].chosenMethodId).toBe("bridge:project_run_command");
    expect(records[1].filters).toContain("denied_operation");
    expect(records[1].candidates).toHaveLength(1);
    expect(records[2].sourceErrors).toHaveLength(1);
    expect(records[2].sourceErrors[0]).toContain("browser source exploded");
  });
});

describe("capability router: checkpoint resumption", () => {
  const bridgeCardCandidate = () =>
    cand({
      methodId: "bridge:project_run_command",
      tool: "project_run_command",
      status: "requires_approval",
    });

  async function issueBridgeCard(userId: string): Promise<string> {
    const outcome = await routeOperation(
      makeRequest(userId, {
        summary: "rm -rf build",
        payload: { kind: "command", argv: ["rm", "-rf", "build"] },
      }),
      { sources: [fakeSource(2, [bridgeCardCandidate()])] },
    );
    if (outcome.outcome !== "needs_authorization" || !outcome.card.requestId) {
      throw new Error("expected a permission card from the router");
    }
    return outcome.card.requestId;
  }

  it("the card carries a checkpoint; approval re-evaluates instead of assuming", async () => {
    const userId = "checkpoint-user";
    const identity = { tenantId, userId };
    const requestId = await issueBridgeCard(userId);

    const checkpoint = getRouteCheckpointByCard(requestId);
    expect(checkpoint?.candidate.methodId).toBe("bridge:project_run_command");
    expect(checkpoint?.card.requestId).toBe(requestId);

    decidePermissionRequest(identity, requestId, "allow_once");
    // The substrate is unchanged (the method still, in itself,
    // requires approval) — but the recorded approval satisfies
    // the checkpoint candidate's authorization step, so the
    // re-evaluation routes it.
    const resumed = await reevaluateRouteCheckpoint(checkpoint!, {
      sources: [fakeSource(2, [bridgeCardCandidate()])],
      approvedRequestId: requestId,
    });
    expect(resumed.outcome).toBe("routed");
    if (resumed.outcome === "routed") {
      expect(resumed.candidate.methodId).toBe("bridge:project_run_command");
    }
    const records = listRouterDecisions(identity, { conversationId });
    expect(records.at(-1)?.resumedFromDecisionId).toBe(checkpoint!.decisionId);
  });

  it("resumption with a changed route does not execute the stored payload", async () => {
    const userId = "resume-changed-user";
    const identity = { tenantId, userId };
    const requestId = await issueBridgeCard(userId);
    decidePermissionRequest(identity, requestId, "allow_once");

    const executions: string[] = [];
    const notes: string[] = [];
    const deps: PermissionResumptionDeps = {
      execute: async (record) => {
        executions.push(record.id);
        return { ok: true, text: "ran" };
      },
      postNote: (_record, text) => {
        notes.push(text);
      },
      isRunLive: () => false,
      reevaluateRoute: (record) =>
        routeReevaluationForRecord(record, {
          sources: [
            fakeSource(2, [
              cand({ methodId: "bridge:project_patch_file", tool: "project_patch_file" }),
            ]),
          ],
        }),
    };
    const outcome = await dispatchPermissionRequest(identity, requestId, deps);
    expect(outcome).toBe("failed");
    expect(executions).toEqual([]);
    expect(notes[0]).toContain("was not run");
    expect(getPermissionRequest(identity, requestId)?.dispatchStatus).toBe("failed");
  });

  it("resumption with an unchanged route executes exactly once", async () => {
    const userId = "resume-same-user";
    const identity = { tenantId, userId };
    const requestId = await issueBridgeCard(userId);
    decidePermissionRequest(identity, requestId, "allow_once");

    const executions: string[] = [];
    const deps: PermissionResumptionDeps = {
      execute: async (record) => {
        executions.push(record.id);
        return { ok: true, text: "The command you approved has run (exit 0)." };
      },
      postNote: () => {},
      isRunLive: () => false,
      reevaluateRoute: (record) =>
        routeReevaluationForRecord(record, {
          sources: [
            fakeSource(2, [
              cand({ methodId: "bridge:project_run_command", tool: "project_run_command" }),
            ]),
          ],
        }),
    };
    const outcome = await dispatchPermissionRequest(identity, requestId, deps);
    expect(outcome).toBe("executed");
    expect(executions).toEqual([requestId]);
    // A second dispatch attempt finds the claim already landed.
    expect(await dispatchPermissionRequest(identity, requestId, deps)).toBeNull();
    expect(executions).toEqual([requestId]);
  });
});

describe("capability router: real adapters", () => {
  it("the bridge adapter enumerates the bridge tool as unavailable for an unconfigured account", async () => {
    const outcome = await routeOperation(makeRequest("default-sources-user"));
    expect(outcome.outcome).toBe("unavailable");
    if (outcome.outcome === "unavailable") {
      expect(outcome.considered.map((candidate) => candidate.methodId)).toContain(
        "bridge:project_run_command",
      );
    }
  });

  it("the Composio adapter enumerates a connected account's approved read as available", async () => {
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
          items: [account],
          next_cursor: null,
          total_pages: 1,
          current_page: 1,
          total_items: 1,
        }),
      ),
    );
    try {
      const source = new ComposioManagedAppsMethodSource();
      const candidates = await source.enumerate({
        identity: who,
        conversationId,
        profile: "pro",
        intent: {
          capability: "gmail",
          operationClass: "read",
          summary: "Find emails in my mailbox",
          summaryHash: permissionSummaryHash("read_connected_app", "Find emails in my mailbox"),
          costClass: "non-billable",
          location: "cloud",
        },
      });
      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({
        rung: 1,
        provider: "connector",
        status: "available",
        connectionId: "ca_one",
        tool: "read_connected_app",
        operation: "GMAIL_FETCH_EMAILS",
      });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
