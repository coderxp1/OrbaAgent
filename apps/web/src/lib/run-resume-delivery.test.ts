import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatRunStore, getChatRunStore } from "@/lib/chat-runs";
import { getConversationStore } from "@/lib/conversations";
import { projectDelivery } from "@/lib/project-worker-artifacts";
import { dispatchProjectOverSsh } from "@/lib/project-worker-ssh";
import { startProjectDispatch } from "@/lib/project-worker-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maybeResumeInterruptedRuns } from "./run-resume";

vi.mock("@/lib/project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

// Cycle 124 regression tests. Before this cycle the resume
// driver ran the bridge review alone, logged its outcome, and
// finished the resumed run "completed" — no repair continuation,
// no closing judgment, no delivery-failure record, no platform
// note (battery attempt 12 build 8, run_0ccaccdf: review
// outcome=incomplete behind a mid-word truncated closing, panel
// left at "Review incomplete"). These tests drive REAL resumed
// runs (an interrupted journal record claimed by
// maybeResumeInterruptedRuns) through the shared post-stream
// delivery pipeline and assert the pipeline engages exactly as
// it does for a live turn.
const scenario = vi.hoisted(() => ({
  calls: 0,
  prompts: [] as string[],
  mode: "repair" as "repair" | "truncated" | "snapshot-fails",
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "initial" as "initial" | "verified",
  checkpoint: null as string | null,
  snapshotFails: false,
}));

const COMPLETE_SUMMARY =
  "The site is finished and delivered: every section is in the served page, all local " +
  "references resolve to real files, every script parses, and the delivery check passed — " +
  "this version is now the current preview in the project panel.";
const WRAP_SUMMARY =
  "The clinic site is finished and delivered: services, team, price list, FAQ, imprint and " +
  "privacy policy are all in the served pages, and the delivery check passed — this version " +
  "is the current preview.";
// The build-8 incident shape: a long closing that ends mid-word
// while the provider reports finishReason "stop".
const TRUNCATED_SEGMENT =
  "The clinic site is assembled: services, team, price list, FAQ and contact are all in the " +
  "served pages, and the imprint page is written and linked from the footer. Impressum is " +
  "closed properly. Now I'll write the privacy policy in sections. That command was over th";

vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({ agentId: "agent-test", agentName: "Test Agent" }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: {
    history: Array<{ role: string; text: string }>;
    onText?: (delta: string) => void;
  }) => {
    scenario.calls += 1;
    scenario.prompts.push(input.history.at(-1)?.text ?? "");
    const call = scenario.calls;
    const respond = (narration: string, segment: string, toolCount: number) => {
      input.onText?.(narration + segment);
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: {
          text: narration + segment,
          narration,
          toolCalls: Array.from({ length: toolCount }, (_, i) => ({
            id: `call-${call}-${i}`,
            name: "project_run_command",
          })),
          toolResults: [],
          finishReason: "stop",
        },
      };
    };
    const workDispatch = () => {
      const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
      const dispatchId = randomUUID();
      const dispatch = startProjectDispatch(db, {
        tenant: "a",
        owner: "alice",
        conversation: "session_1700000000000",
        run: "run-test",
        request: dispatchId,
      });
      dispatch.running();
      dispatch.finish("completed", 0);
      worker.checkpoint = dispatchId;
    };
    if (scenario.mode === "repair") {
      if (call === 1) {
        // Resumed primary: real work, but the site it leaves is
        // incomplete (a referenced photograph is missing), so
        // the delivery check must send it back once.
        workDispatch();
        return respond("Building the site. ", "Lessons, instructors and gallery are drafted.", 10);
      }
      // Repair continuation: the site is completed.
      worker.phase = "verified";
      workDispatch();
      return respond("Repairing the delivery problems. ", COMPLETE_SUMMARY, 6);
    }
    if (scenario.mode === "truncated") {
      // The site passes its review immediately; only the
      // closing text is broken (truncated mid-word).
      worker.phase = "verified";
      workDispatch();
      if (call === 1) return respond("Building the clinic site. ", TRUNCATED_SEGMENT, 10);
      // Wrap-up call.
      return respond("", WRAP_SUMMARY, 0);
    }
    // snapshot-fails: both the primary and the repair call do
    // their work, but the workspace snapshot can never be
    // fetched, so no review can pass and nothing can publish.
    workDispatch();
    return respond("Building the site. ", COMPLETE_SUMMARY, 10);
  },
}));

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Site</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Site</h1></header>
<main><section><h2>Welcome</h2><img src="assets/hero.jpg" alt="Hero"></section></main>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "initial" | "verified"): Array<[string, string]> {
  const files: Array<[string, string]> = [
    ["site/index.html", page],
    ["site/styles.css", "body { font-family: Georgia, serif; }"],
    ["site/assets/main.js", "document.body.classList.add('ready');"],
  ];
  // The initial snapshot references assets/hero.jpg but does not
  // contain it (the unresolved reference); the verified phase
  // serves it.
  if (phase === "verified") files.push(["site/assets/hero.jpg", "fake-jpeg-bytes"]);
  return files;
}

function installFakeWorker() {
  vi.mocked(dispatchProjectOverSsh).mockImplementation(
    async (
      _config: string,
      command: { body: string },
      _signal: AbortSignal,
      operation?: string,
    ) => {
      const request = JSON.parse(command.body) as {
        requestId: string;
        taskId: string;
        tenantId: string;
        dispatchId?: string;
      };
      if (operation === "checkpoint") {
        const text = JSON.stringify({
          requestId: request.requestId,
          taskId: request.taskId,
          tenantId: request.tenantId,
          dispatchId: worker.checkpoint,
        });
        const signature = createHmac("sha256", worker.key)
          .update("RESULT /v1/project-checkpoint\n")
          .update(text)
          .digest("hex");
        return new Response(text, {
          status: 200,
          headers: { "x-orba-worker-result": signature },
        });
      }
      if (worker.snapshotFails) throw new Error("Private transfer unavailable");
      const body = JSON.stringify({
        requestId: request.requestId,
        taskId: request.taskId,
        tenantId: request.tenantId,
        dispatchId: request.dispatchId,
        files: siteFiles(worker.phase).map(([path, content]) => {
          const bytes = Buffer.from(content);
          return {
            path,
            base64: bytes.toString("base64"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
        }),
      });
      const signature = createHmac("sha256", worker.key)
        .update("RESULT /v1/project-snapshot\n")
        .update(body)
        .digest("hex");
      return new Response(body, {
        status: 200,
        headers: { "x-orba-worker-result": signature },
      });
    },
  );
}

const conversation = "session_1700000000000";
const ORIGINAL_RUN = "run_original124";

let root: string;
let dbFile: string;
let runsFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "run-resume-delivery-"));
  dbFile = join(root, "worker-state.sqlite");
  runsFile = join(root, "runs.sqlite");
  scenario.calls = 0;
  scenario.prompts = [];
  scenario.mode = "repair";
  worker.phase = "initial";
  worker.checkpoint = null;
  worker.snapshotFails = false;
  installFakeWorker();
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", runsFile);
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", dbFile);
  const keyFile = join(root, "worker-key");
  await writeFile(keyFile, worker.key);
  vi.stubEnv("ORBA_PROJECT_WORKER_KEY_FILE", keyFile);
  vi.stubEnv("ORBA_PROJECT_WORKER_SSH_CONFIG_FILE", join(root, "ssh-config"));
  // The project exists in the worker state before the
  // interruption (the interrupted run was mid-build).
  const seed = startProjectDispatch(dbFile, {
    tenant: "a",
    owner: "alice",
    conversation,
    run: "run-seed",
    request: randomUUID(),
  });
  seed.running();
  seed.finish("completed", 0);
  // The stored conversation the resume driver rebuilds from.
  getConversationStore()?.upsert(
    { tenantId: "a", userId: "alice" },
    {
      id: conversation,
      title: "Website build",
      messages: [
        { role: "user", content: "Build a complete website for my business, with all sections and photography." },
        { role: "assistant", content: "Starting the build now." },
      ],
      createdAt: 1,
      updatedAt: 1,
    },
  );
  // The interrupted run: started and profiled, then the process
  // died — a fresh store instance over the same journal marks
  // the orphaned "running" record interrupted, exactly as a
  // restarted process does.
  const store = getChatRunStore()!;
  store.start({
    runId: ORIGINAL_RUN,
    traceId: "req-resume124",
    conversationId: conversation,
    tenantId: "a",
    userId: "alice",
  });
  store.recordProfile(ORIGINAL_RUN, "max");
  new ChatRunStore(runsFile);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Claim and drive the resume, then wait for the resumed run's
 * journal record to close. Returns the resumed run's record. */
async function driveResume() {
  maybeResumeInterruptedRuns({ tenantId: "a", userId: "alice", conversationId: conversation });
  const store = getChatRunStore()!;
  const deadline = Date.now() + 45_000;
  for (;;) {
    const resumed = store
      .listForConversation(conversation, "a", "alice")
      .find((run) => run.runId !== ORIGINAL_RUN);
    if (resumed && resumed.status !== "running") return resumed;
    if (Date.now() > deadline)
      throw new Error(`resumed run did not finish in time (status: ${resumed?.status ?? "not started"})`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("resumed runs go through the post-stream delivery pipeline (cycle 124)", () => {
  it(
    "(a) a review that comes back incomplete engages the repair continuation instead of completing silently",
    { timeout: 60_000 },
    async () => {
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + exactly one repair continuation, prompted with
      // the delivery verdict.
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      // The repaired site was re-reviewed and promoted; no
      // delivery failure stands.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
      expect(resumed.text).toContain("The site is finished and delivered");
    },
  );

  it(
    "(b) a truncated closing is routed through the closing judgment and takes the wrap-up",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "truncated";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + exactly one wrap-up (the review passed, so no
      // repair and no finish continuation).
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain("The work for this task is now complete");
      // The wrap-up's summary, not the mid-word fragment, is how
      // the run closes.
      expect(resumed.text).toContain("The clinic site is finished and delivered");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "(c) a run whose delivery still fails after its continuation records a delivery failure and closes with the platform note",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "snapshot-fails";
      worker.snapshotFails = true;
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + the repair continuation the failed review
      // engaged.
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      // The failure is on the project's record, keyed to the
      // resumed run, and the platform's delivery note — not the
      // agent's success summary — closes the run.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(resumed.text).toContain(
        "Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version",
      );
    },
  );
});
