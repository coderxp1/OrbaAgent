import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDelivery } from "@/lib/project-worker-artifacts";
import { dispatchProjectOverSsh } from "@/lib/project-worker-ssh";
import { startProjectDispatch } from "@/lib/project-worker-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

// Cycle 116 incident replay (battery attempt 4, build 2,
// session_1796882136177): the agent stops mid-build. Its last
// verified dispatch (A) finished real work, but the run's final
// dispatch (B) failed — and a worker command deletes the replay
// checkpoint when it starts and rewrites it only on a clean
// exit, so the run ends with NO checkpoint at all. The review's
// checkpoint query answers null, its only fallback anchor (A)
// is refused by the worker (a snapshot may only name the
// checkpoint dispatch), and the review errors with "Snapshot
// unavailable for this dispatch". Before cycle 116 nothing
// engaged: the repair loop and the cycle-112 continuation both
// gated on the delivery pointers, and the publishable pointer —
// keyed on the newest dispatch row of any state — sat at null
// on both sides of the run (held there by B), while no version
// existed on either side. The site was finished only when the
// user's next message arrived as a new run. The platform's
// snapshot / review machinery runs FOR REAL here; a fake worker
// answers the signed checkpoint and snapshot requests with the
// incident's exact behavior.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "repairs" as "repairs" | "stuck" | "chat-only",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "broken" as "broken" | "fixed",
  checkpoint: null as string | null,
}));

const PRIMARY_FRAGMENT = "Photos are generated and the styles are written; the pages come next.";
const REPAIRED_SUMMARY =
  "Done. The clinic site is finished: treatments, team, prices, FAQ and the " +
  "appointment form are all in the served page, and every reference resolves.";
const STUCK_SUMMARY =
  "I rebuilt the pages and wired the form, but the finished site still " +
  "isn't in the preview yet.";
const CHAT_ANSWER =
  "The practice is open Monday to Friday, 8:00 to 18:00, and Saturday by appointment.";

function createDispatch(outcome: "completed" | "failed"): string {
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
  dispatch.finish(outcome, outcome === "completed" ? 0 : 1);
  return dispatchId;
}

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
    let summary: string;
    if (scenario.mode === "chat-only") {
      // A plain answer: no tools, no dispatches — the run leaves
      // the delivery state exactly as it found it.
      summary = CHAT_ANSWER;
      input.onText?.(summary);
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: { text: summary, toolCalls: [], toolResults: [], finishReason: "stop" },
      };
    }
    if (scenario.calls === 1) {
      // The incident's dispatch shape: real verified work (A),
      // then a final dispatch (B) that fails — deleting the
      // worker's replay checkpoint on its way in and never
      // rewriting it.
      createDispatch("completed");
      createDispatch("failed");
      worker.checkpoint = null;
      summary = PRIMARY_FRAGMENT;
    } else if (scenario.mode === "repairs") {
      // The repair pass finishes the site and leaves a clean
      // verified state behind.
      worker.checkpoint = createDispatch("completed");
      worker.phase = "fixed";
      summary = REPAIRED_SUMMARY;
    } else {
      // The repair pass works and verifies, but the site files
      // still reference the missing favicon — and its own
      // summary says the result is not in the preview.
      worker.checkpoint = createDispatch("completed");
      summary = STUCK_SUMMARY;
    }
    const narration = "Working on the clinic site. ";
    input.onText?.(narration + summary);
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: {
        text: narration + summary,
        narration,
        toolCalls: [
          { id: `call-${scenario.calls}-1`, name: "project_patch_file" },
          { id: `call-${scenario.calls}-2`, name: "project_run_command" },
          { id: `call-${scenario.calls}-3`, name: "project_read_file" },
        ],
        toolResults: [],
        finishReason: "stop",
      },
    };
  },
}));

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Zahnarztpraxis Isar</title>
<link rel="icon" href="favicon.svg">
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Zahnarztpraxis Isar</h1></header>
<main>
<section id="treatments"><h2>Treatments</h2></section>
<section id="termin"><h2>Request an appointment</h2><p>We reply within one working day.</p></section>
</main>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "broken" | "fixed"): Array<[string, string]> {
  const files: Array<[string, string]> = [
    ["site/index.html", page],
    ["site/styles.css", "body { font-family: sans-serif; }"],
    [
      "site/assets/main.js",
      "document.addEventListener('DOMContentLoaded', () => { document.body.classList.add('ready'); });",
    ],
  ];
  // The incident's concrete defect: index.html references
  // favicon.svg, which the unfinished build never created.
  if (phase === "fixed")
    files.push([
      "site/favicon.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#0e6b5c"/></svg>',
    ]);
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
      // The worker can only snapshot the dispatch its replay
      // checkpoint names; anything else is the unstructured 409
      // the web tier collapses into "Snapshot unavailable for
      // this dispatch" (cycle 111 pinned exactly this split).
      if (request.dispatchId !== worker.checkpoint) {
        return new Response(JSON.stringify({ error: "snapshot_dispatch_is_not_current" }), {
          status: 409,
        });
      }
      const files = siteFiles(worker.phase).map(([path, content]) => {
        const bytes = Buffer.from(content);
        return {
          path,
          base64: bytes.toString("base64"),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      });
      const body = JSON.stringify({
        requestId: request.requestId,
        taskId: request.taskId,
        tenantId: request.tenantId,
        dispatchId: request.dispatchId,
        files,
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

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const conversation = "session_1700000000000";

let root: string;
let dbFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-delivery-repair-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "repairs";
  scenario.prompts = [];
  worker.phase = "broken";
  worker.checkpoint = null;
  installFakeWorker();
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [hash("caller-a")]: { tenantId: "a", userId: "alice" } }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", dbFile);
  const keyFile = join(root, "worker-key");
  await writeFile(keyFile, worker.key);
  vi.stubEnv("ORBA_PROJECT_WORKER_KEY_FILE", keyFile);
  vi.stubEnv("ORBA_PROJECT_WORKER_SSH_CONFIG_FILE", join(root, "ssh-config"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function sendChat() {
  return POST(
    new Request("https://orbaagent.dev/api/chat", {
      method: "POST",
      headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          {
            role: "user",
            content:
              "Build a complete website for Zahnarztpraxis Isar, a dental clinic in Munich, Germany.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-delivery-repair" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose delivery review cannot capture the workspace (cycle 116)", () => {
  it(
    "sends the agent back once with the capture failure; a finished repair closes normally with the new version",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly ONE repair continuation.
      expect(scenario.calls).toBe(2);
      // The repair prompt quotes the concrete review outcome —
      // the capture failure itself, with the cycle-116 guidance
      // for leaving an attestable final state.
      expect(scenario.prompts[1]).toContain("did not pass yet");
      expect(scenario.prompts[1]).toContain("Snapshot unavailable for this dispatch");
      expect(scenario.prompts[1]).toContain("could not capture the workspace");
      // Cycle 151: the repair prompt BODY asserts tool
      // availability unconditionally. The mocked primary result
      // carries no tool results, so the toolResultsContext
      // header is absent here — only the body assertion can
      // satisfy this (attempt 23 build 5: the agent concluded
      // its toolset was gone and the repair pass repeated it).
      expect(scenario.prompts[1]).toContain(
        "a tool call that fails is a single failed call",
      );
      expect(scenario.prompts[1]).toContain(
        "Your Orba project tools are attached to this conversation",
      );
      // The repaired summary closes the turn; no platform note.
      expect(body).toContain("The clinic site is finished");
      expect(body).not.toContain("Delivery note from Orba");
      // The finished site was published, reviewed and promoted,
      // and the delivery failure the first review recorded is
      // cleared.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "a repair that still cannot publish closes with the platform note after the repair, completion and finish continuations, even when its summary also declares incompleteness",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "stuck";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // The stuck chain under the current pipeline is FOUR calls.
      // This test was written at cycle 116 (a69cb07), when the
      // budget was primary + one repair continuation. Cycle 121
      // (ad4b7b8) intentionally added the final completion pass
      // for still-unpublished deliveries, and cycle 129 (4f91ede)
      // added judging the wrap-up's own closing, whose declaring
      // summary takes the finish continuation. So the chain is:
      // primary + repair continuation + final completion pass +
      // finish continuation = 4 — verified against the recorded
      // prompts below, not just the count.
      expect(scenario.calls).toBe(4);
      expect(scenario.prompts[1]).toContain("did not pass yet");
      expect(scenario.prompts[2]).toContain("still did not pass after a repair pass");
      expect(scenario.prompts[2]).toContain("favicon.svg");
      // Cycle 151: the completion-pass prompt body carries the
      // same unconditional tool-availability assertion as the
      // repair body (again with an empty toolResults record, so
      // the conditional header cannot be what satisfies this).
      expect(scenario.prompts[1]).toContain(
        "a tool call that fails is a single failed call",
      );
      expect(scenario.prompts[2]).toContain(
        "a tool call that fails is a single failed call",
      );
      expect(scenario.prompts[2]).toContain(
        "Your Orba project tools are attached to this conversation",
      );
      expect(scenario.prompts[3]).toContain("Write a concise final summary");
      // The agent's declaring summary is present but is not the
      // last word: the honest close records it and the platform
      // note closes the turn.
      expect(body).toContain("isn't in the preview yet");
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("the requested change could not be completed in this run");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("isn't in the preview yet"),
      );
      // Nothing was ever published, and the recorded failure
      // carries the agent's own declaration.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
      expect(delivery?.deliveryFailure?.reason).toContain("isn't in the preview");
    },
  );

  it(
    "a run that produces no work gets no continuation, even over a project with stranded work and a refusing review",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "chat-only";
      // Pre-existing stranded state from an earlier run: a
      // completed dispatch whose work was never published, the
      // worker checkpoint naming it, and site files the
      // publication gate will refuse (the missing favicon).
      worker.checkpoint = createDispatch("completed");
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // The plain answer stands alone: the review's refusal is
      // about work this run never touched, so no continuation is
      // sent — the engagement test is run-scoped.
      expect(scenario.calls).toBe(1);
      expect(body).toContain("The practice is open Monday to Friday");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
    },
  );
});
