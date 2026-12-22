import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPostStreamDelivery } from "./run-delivery-pipeline.js";

/**
 * Cycle 152 (ChatGPT reply #33; DIAG-TOOL-ATTACHMENT):
 * engagement classification and the one bounded re-drive.
 *
 * The delivery pipeline's collaborators are mocked at the
 * module boundary — the bridge review, the project store,
 * the Langdock primary call, and the cycle-152 agent-call
 * counter in mcp-execution (whose real attribution behaviour
 * is pinned separately in mcp-execution-attribution.test.ts;
 * here the counter is a faithful stand-in the scenarios set
 * and the fake passes increment, exactly as real dispatches
 * would). The scenarios replay the cycle-151 qualification
 * shape (run_d14efe46: the agent worked entirely in its
 * sandbox, zero agent-attributed bridge calls, the review
 * refused a snapshot with no entry page) and its neighbours.
 */

const harness = vi.hoisted(() => ({
  primaryCalls: [] as Array<{ history: Array<{ role: string; text: string }> }>,
  primaryImpl: null as
    | null
    | ((input: { history: Array<{ role: string; text: string }> }, callIndex: number) => unknown),
  reviewQueue: [] as Array<Record<string, unknown>>,
  counts: new Map<string, number>(),
  failureRecords: [] as Array<{ reason: string; runId: string }>,
  bridgeState: null as { newestVersionId: string | null; publishable: string | null } | null,
  delivery: null as {
    currentPreview: string | null;
    versions: Array<{ id: string; dispatch: string }>;
    deliveryFailure: { reason: string; run: string } | null;
  } | null,
  latestDispatch: null as string | null,
}));

vi.mock("./mcp-execution", () => ({
  agentBridgeCallCount: (runId: string) => harness.counts.get(runId) ?? 0,
  recordAgentBridgeCall: (runId: string) =>
    harness.counts.set(runId, (harness.counts.get(runId) ?? 0) + 1),
  clearAgentBridgeCallCount: (runId: string) => {
    harness.counts.delete(runId);
  },
}));

vi.mock("./bridge-project-review", () => ({
  bridgeProjectState: () => harness.bridgeState,
  reviewBridgeProjectAfterRun: async () =>
    harness.reviewQueue.shift() ?? { outcome: "reviewed", problems: [] },
}));

vi.mock("./project-worker-artifacts", () => ({
  projectDelivery: () => harness.delivery,
  projectLatestCompletedDispatch: () =>
    harness.latestDispatch ? { dispatch: harness.latestDispatch } : null,
  recordProjectDeliveryFailure: (
    _dbPath: string,
    _tenantId: string,
    _userId: string,
    _conversationId: string,
    reason: string,
    runId: string,
  ) => {
    harness.failureRecords.push({ reason, runId });
  },
}));

vi.mock("./langdock-primary", () => ({
  runLangdockPrimaryChat: async (input: { history: Array<{ role: string; text: string }> }) => {
    harness.primaryCalls.push(input);
    const callIndex = harness.primaryCalls.length;
    if (harness.primaryImpl) return harness.primaryImpl(input, callIndex);
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: callResult("The work is complete and verified.", []),
    };
  },
}));

vi.mock("./chat-assets", () => ({
  persistChatMedia: async () => null,
}));

vi.mock("./delegation", () => ({
  videoUrlsInRunOutput: () => [],
}));

vi.mock("./wrap-up-retry", () => ({
  retryWrapUpCall: async (attempt: () => Promise<unknown>) => attempt(),
}));

const CONVERSATION = "session_1700000000000";
const BUILD_REQUEST =
  "Build a complete website for Viña Altamira, a vineyard and winery in Mendoza, Argentina.";

const SANDBOX_SEGMENT =
  "I built the vineyard site in my own working folder instead: the entry page, stylesheet, " +
  "script and photographs are all assembled there as files, the navigation is wired, and the " +
  "pages render the way I intended in that environment.";
const REDRIVE_SANDBOX_SEGMENT =
  "I worked in my own working folder again: the vineyard pages, stylesheet, script and " +
  "photographs are assembled there as local files, the sections are complete, and the site " +
  "renders as designed in that environment.";
const ENGAGED_SEGMENT =
  "The vineyard site is finished in the project workspace: the entry page, stylesheet, " +
  "script and photographs are all in place, every reference resolves to a real file, and " +
  "the complete site is the current preview.";
const REPAIR_SEGMENT =
  "The repair pass is complete: the missing file is written, every reference in the pages " +
  "was checked against the workspace files, and the site structure is otherwise unchanged — " +
  "all sections remain in the served pages exactly as they were.";

function callResult(
  segment: string,
  toolCalls: Array<{ id: string; name: string }>,
): Record<string, unknown> {
  const narration = "Working. ";
  return {
    text: narration + segment,
    narration,
    images: [],
    toolCalls,
    toolResults: [],
    finishReason: "stop",
  };
}

const FAKE_AGENT = { agentId: "agent-test", agentName: "Test Agent", model: "test-model" };

function pipelineArgs(
  firstResult: Record<string, unknown>,
  runId: string,
  baseline?: Record<string, unknown>,
): Parameters<typeof runPostStreamDelivery>[0] {
  return {
    profile: "max",
    history: [{ role: "user", text: BUILD_REQUEST }],
    identity: { tenantId: "a", userId: "alice" },
    conversationId: CONVERSATION,
    runId,
    signal: new AbortController().signal,
    agent: FAKE_AGENT,
    result: firstResult,
    baseline: baseline ?? {
      bridgeBefore: { newestVersionId: null, publishable: null },
      previewBefore: null,
      latestCompletedDispatch: null,
    },
    callbacks: {},
  } as unknown as Parameters<typeof runPostStreamDelivery>[0];
}

const REFUSAL_NO_ENTRY = {
  outcome:
    "error:Project publication refused: no entry page (index.html) found in the snapshot",
  problems: ["no entry page (index.html) found in the snapshot"],
  reason: "Project publication refused: no entry page (index.html) found in the snapshot",
  refusalCategory: "T",
  digest: "dg-noentry",
};
const REFUSAL_FAVICON = {
  outcome:
    "error:Project publication refused: unresolved local references: - index.html: \"assets/favicon.svg\"",
  problems: ["index.html references assets/favicon.svg, which does not resolve"],
  reason:
    "Project publication refused: unresolved local references: - index.html: \"assets/favicon.svg\"",
  refusalCategory: "T",
  digest: "dg-favicon",
};
const REVIEWED = { outcome: "reviewed", problems: [], digest: "dg-reviewed" };

/** The cycle-151 qualification shape: native tools only. */
function sandboxFirstPass(): Record<string, unknown> {
  return callResult(SANDBOX_SEGMENT, [
    { id: "c1", name: "tool_search_tool" },
    { id: "c2", name: "bash" },
    { id: "c3", name: "image_generation" },
  ]);
}

let savedDbPath: string | undefined;

beforeEach(() => {
  savedDbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = "/tmp/orba-cycle152-test-state.db";
  harness.primaryCalls = [];
  harness.primaryImpl = null;
  harness.reviewQueue = [];
  harness.counts = new Map();
  harness.failureRecords = [];
  harness.bridgeState = { newestVersionId: null, publishable: "disp-ingest" };
  harness.delivery = { currentPreview: null, versions: [], deliveryFailure: null };
  harness.latestDispatch = null;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  if (savedDbPath === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = savedDbPath;
  vi.restoreAllMocks();
});

describe("cycle 152 engagement classification and re-drive", () => {
  it("zero engagement + no bridge tools in the inventory: 'tools not attached', one re-drive, honest close, no repair", async () => {
    const runId = "run_152_not_attached";
    harness.reviewQueue = [REFUSAL_NO_ENTRY, REFUSAL_NO_ENTRY];
    // The re-drive repeats the sandbox build and still makes
    // no agent-attributed bridge call.
    harness.primaryImpl = async () => ({
      agent: FAKE_AGENT,
      result: callResult(REDRIVE_SANDBOX_SEGMENT, [
        { id: "r1", name: "tool_search_tool" },
        { id: "r2", name: "bash" },
        { id: "r3", name: "list" },
      ]),
    });

    const { result } = await runPostStreamDelivery(
      pipelineArgs(sandboxFirstPass(), runId),
    );

    // Exactly ONE pipeline pass: the re-drive. No second
    // re-drive (non-recursive) and no ordinary repair pass.
    expect(harness.primaryCalls).toHaveLength(1);
    const prompt = harness.primaryCalls[0].history.at(-1)?.text ?? "";
    expect(prompt).toContain("load the Orba Execution Engine workspace tools");
    expect(prompt).toContain("project_write_file");
    expect(prompt).toContain("IN THE PROJECT WORKSPACE");
    // The honest close: recorded, with the restrained label.
    expect(harness.failureRecords).toHaveLength(1);
    expect(harness.failureRecords[0].runId).toBe(runId);
    expect(harness.failureRecords[0].reason).toContain("tools not attached");
    expect(harness.failureRecords[0].reason).not.toContain("workspace engagement failure");
    expect(result.text).toContain("Delivery note from Orba");
    expect(result.text).toContain("tools not attached");
  });

  it("the classification also fires on an incomplete verdict, not only a publication refusal", async () => {
    const runId = "run_152_incomplete";
    harness.reviewQueue = [
      { outcome: "incomplete", problems: ["the entry page is a stub"], digest: "dg-stub" },
      { outcome: "incomplete", problems: ["the entry page is a stub"], digest: "dg-stub" },
    ];
    harness.primaryImpl = async () => ({
      agent: FAKE_AGENT,
      result: callResult(REDRIVE_SANDBOX_SEGMENT, [{ id: "r1", name: "bash" }]),
    });

    const { result } = await runPostStreamDelivery(
      pipelineArgs(sandboxFirstPass(), runId),
    );

    expect(harness.primaryCalls).toHaveLength(1);
    expect(harness.primaryCalls[0].history.at(-1)?.text ?? "").toContain(
      "load the Orba Execution Engine workspace tools",
    );
    expect(harness.failureRecords).toHaveLength(1);
    expect(harness.failureRecords[0].reason).toContain("tools not attached");
    expect(result.text).toContain("tools not attached");
  });

  it("zero attributed calls but bridge tools in the streamed inventory: 'workspace engagement failure', never 'tools not attached'", async () => {
    const runId = "run_152_engagement_failure";
    harness.reviewQueue = [REFUSAL_NO_ENTRY, REFUSAL_NO_ENTRY];
    harness.primaryImpl = async () => ({
      agent: FAKE_AGENT,
      result: callResult(REDRIVE_SANDBOX_SEGMENT, [{ id: "r1", name: "bash" }]),
    });
    // The stream shows a (connection-prefixed) bridge call,
    // yet the bridge attributed none to the agent: engagement
    // failure is the accurate label; non-attachment is not
    // established.
    const firstPass = callResult(SANDBOX_SEGMENT, [
      { id: "c1", name: "tool_search_tool" },
      { id: "c2", name: "mcp_orba_execution_engine_project_run_command" },
      { id: "c3", name: "bash" },
    ]);

    const { result } = await runPostStreamDelivery(pipelineArgs(firstPass, runId));

    expect(harness.primaryCalls).toHaveLength(1);
    expect(harness.failureRecords).toHaveLength(1);
    expect(harness.failureRecords[0].reason).toContain("workspace engagement failure");
    expect(harness.failureRecords[0].reason).not.toContain("tools not attached");
    expect(result.text).toContain("workspace engagement failure");
    expect(result.text).not.toContain("tools not attached");
  });

  it("a re-drive that engages and delivers resumes the ordinary flow: no classification close, no extra passes", async () => {
    const runId = "run_152_redrive_engages";
    harness.reviewQueue = [REFUSAL_NO_ENTRY, REVIEWED];
    harness.primaryImpl = async () => {
      // The re-driven agent loads the tools and calls the
      // bridge four times (the real dispatch increments the
      // same counter; the stand-in records them identically).
      for (let i = 0; i < 4; i++) {
        harness.counts.set(runId, (harness.counts.get(runId) ?? 0) + 1);
      }
      harness.bridgeState = { newestVersionId: "v1", publishable: "disp-2" };
      harness.delivery = {
        currentPreview: "v1",
        versions: [{ id: "v1", dispatch: "disp-2" }],
        deliveryFailure: null,
      };
      return {
        agent: FAKE_AGENT,
        result: callResult(ENGAGED_SEGMENT, [
          { id: "r1", name: "mcp_orba_execution_engine_project_run_command" },
          { id: "r2", name: "mcp_orba_execution_engine_project_write_file" },
        ]),
      };
    };

    const { result } = await runPostStreamDelivery(
      pipelineArgs(sandboxFirstPass(), runId),
    );

    expect(harness.primaryCalls).toHaveLength(1);
    expect(harness.primaryCalls[0].history.at(-1)?.text ?? "").toContain(
      "load the Orba Execution Engine workspace tools",
    );
    expect(harness.failureRecords).toHaveLength(0);
    expect(result.text).not.toContain("Delivery note from Orba");
    expect(result.text).not.toContain("tools not attached");
  });

  it("an engaged run follows today's flow unchanged: ordinary repair with the cycle-151 assertion, no re-drive", async () => {
    const runId = "run_152_engaged_repair";
    // The first pass used the bridge (three agent-attributed
    // calls, as real dispatches would have recorded).
    harness.counts.set(runId, 3);
    harness.reviewQueue = [REFUSAL_FAVICON, REVIEWED];
    harness.primaryImpl = async () => ({
      agent: FAKE_AGENT,
      result: callResult(REPAIR_SEGMENT, [{ id: "r1", name: "project_patch_file" }]),
    });
    const firstPass = callResult(REPAIR_SEGMENT, [
      { id: "c1", name: "project_run_command" },
      { id: "c2", name: "project_patch_file" },
      { id: "c3", name: "project_read_file" },
    ]);

    const { result } = await runPostStreamDelivery(pipelineArgs(firstPass, runId));

    expect(harness.primaryCalls).toHaveLength(1);
    const prompt = harness.primaryCalls[0].history.at(-1)?.text ?? "";
    expect(prompt).not.toContain("load the Orba Execution Engine workspace tools");
    expect(prompt).toContain("did not pass yet");
    // Cycle 151 preserved: the repair prompt still carries the
    // unconditional tool-availability assertion.
    expect(prompt).toContain("Your Orba project tools are attached to this conversation");
    expect(harness.failureRecords).toHaveLength(0);
    expect(result.text).not.toContain("tools not attached");
  });

  it("normalizeToolName: a prefixed write-tool name attests a project change for the unchanged-unattested machinery", async () => {
    const runId = "run_152_normalized_names";
    harness.counts.set(runId, 2);
    harness.bridgeState = { newestVersionId: "v1", publishable: "disp-0" };
    harness.latestDispatch = "disp-1";
    harness.delivery = {
      currentPreview: "v1",
      versions: [{ id: "v1", dispatch: "disp-0" }],
      deliveryFailure: null,
    };
    harness.reviewQueue = [
      { outcome: "unchanged-unattested", problems: [] },
      REVIEWED,
    ];
    harness.primaryImpl = async () => ({
      agent: FAKE_AGENT,
      result: callResult(REPAIR_SEGMENT, [
        { id: "r1", name: "mcp_orba_execution_engine_project_run_command" },
      ]),
    });
    // The run's only mutation-capable call is streamed under
    // its connection-prefixed name. Before cycle 152 the raw
    // comparison in runAttemptedProjectChange could not match
    // it, the unchanged-unattested repair gate stayed shut,
    // and this run would have taken no pass at all.
    const firstPass = callResult(REPAIR_SEGMENT, [
      { id: "c1", name: "mcp_orba_execution_engine_project_write_file" },
    ]);
    const baseline = {
      bridgeBefore: { newestVersionId: "v1", publishable: "disp-0" },
      previewBefore: "v1",
      latestCompletedDispatch: "disp-0",
    };

    await runPostStreamDelivery(pipelineArgs(firstPass, runId, baseline));

    expect(harness.primaryCalls).toHaveLength(1);
    const prompt = harness.primaryCalls[0].history.at(-1)?.text ?? "";
    expect(prompt).toContain("found it unchanged");
    expect(prompt).not.toContain("load the Orba Execution Engine workspace tools");
  });

  it("a class S refusal never engages the re-drive (or any recovery pass)", async () => {
    const runId = "run_152_class_s";
    harness.reviewQueue = [{ ...REFUSAL_FAVICON, refusalCategory: "S" }];

    await runPostStreamDelivery(pipelineArgs(sandboxFirstPass(), runId));

    expect(harness.primaryCalls).toHaveLength(0);
    // The refusal itself is still recorded by the pre-existing
    // machinery (that is today's behaviour for every refusal);
    // what cycle 152 must never add is an ENGAGEMENT record —
    // no classification, no re-drive, no honest-close reason
    // of its own against a security boundary.
    expect(
      harness.failureRecords.every(
        (record) =>
          !record.reason.includes("tools not attached") &&
          !record.reason.includes("workspace engagement failure"),
      ),
    ).toBe(true);
  });

  it("an infrastructure-failure review (no bytes judged) never engages the re-drive", async () => {
    const runId = "run_152_infrastructure";
    harness.bridgeState = { newestVersionId: null, publishable: null };
    harness.reviewQueue = [
      {
        outcome: "error:Snapshot unavailable for this dispatch",
        problems: [],
        infrastructureFailure: true,
      },
    ];

    await runPostStreamDelivery(pipelineArgs(sandboxFirstPass(), runId));

    expect(harness.primaryCalls).toHaveLength(0);
    expect(harness.failureRecords).toHaveLength(0);
  });
});
