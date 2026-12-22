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

// Cycle 148 incident replay (battery attempt 21, build 9,
// session_1797698883506, run_6f6e61e2): the corrective passes
// are consumed by successive defect families — the first
// review refuses on a missing favicon, the repair fixes it
// and the re-review refuses on a dangling "#contactForm"
// anchor, the final completion pass fixes the anchor in a
// dispatch that settles only after the pass closed (a
// detached execution outliving its pass, the cycle-132
// shape), so the completion pass's re-review judges the
// pre-fix snapshot, refuses with the identical problem set,
// and the loop closes the run as a delivery failure — while
// the workspace's final state passes every gate. ChatGPT
// reply #17 approved exactly one remedy: a bounded TERMINAL
// re-review of the fresh artifact when the deliverable
// changed after the final reviewed state, with no agent
// corrective pass after it. The platform's machinery runs
// for real here; the fake worker models the late settlement
// by advancing its replay checkpoint to the fix dispatch
// only once the completion re-review has snapshotted the
// pre-fix state.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "late-fix" as "late-fix" | "late-broken" | "unchanged",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  checkpoint: null as string | null,
  phaseByDispatch: new Map<string, SitePhase>(),
  pendingCheckpoint: null as string | null,
  flipArmed: false,
  preFixSnapshotServed: false,
}));

type SitePhase = "v1" | "v2" | "v3" | "v3broken";

const PRIMARY_FRAGMENT = "Photos are generated and the styles are written; the pages come next.";
const REPAIR_SUMMARY =
  "I added the missing icon, rebuilt the pages and checked every reference in the served files.";
// The completion pass's closing, deliberately over the
// wrap-up's 200-character fragment threshold: after three
// merged calls the run carries nine tool calls, and a shorter
// closing would read as a fragment answer and earn a wrap-up
// call that is not part of the chain under test.
const COMPLETION_SUMMARY =
  "Done. The clinic site is finished: treatments, team, prices, FAQ and the " +
  "appointment form are all in the served page, every reference resolves, " +
  "the icon is in place, and the contact anchor now lands on the form " +
  "section it names.";

function createDispatch(phase: SitePhase): string {
  const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
  const dispatchId = randomUUID();
  const dispatch = startProjectDispatch(db, {
    tenant: "a",
    owner: "alice",
    conversation: "session_1700000000001",
    run: "run-test",
    request: dispatchId,
  });
  dispatch.running();
  dispatch.finish("completed", 0);
  worker.phaseByDispatch.set(dispatchId, phase);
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
    if (scenario.calls === 1) {
      // The build's first state: a finished-looking site whose
      // icon was never created (refusal family 1).
      worker.checkpoint = createDispatch("v1");
      summary = PRIMARY_FRAGMENT;
    } else if (scenario.calls === 2) {
      // The repair pass: the icon now exists, but the page
      // links to a "#contactForm" anchor no element carries
      // (refusal family 2).
      worker.checkpoint = createDispatch("v2");
      summary = REPAIR_SUMMARY;
    } else {
      // The final completion pass: its own last dispatch is
      // the state its re-review will judge — still family 2 —
      // while the anchor fix itself lands in a further
      // dispatch that settles only after the pass has closed.
      worker.checkpoint = createDispatch("v2");
      if (scenario.mode !== "unchanged") {
        worker.pendingCheckpoint = createDispatch(
          scenario.mode === "late-fix" ? "v3" : "v3broken",
        );
        worker.flipArmed = true;
        worker.preFixSnapshotServed = false;
      }
      summary = COMPLETION_SUMMARY;
    }
    const narration = "Working on the clinic site. ";
    input.onText?.(narration + summary);
    // Cycle 152: the three bridge calls this fake reports
    // stand for real bridge dispatches — in production each
    // would have passed through callMcpExecutionTool carrying
    // the run's token and been attributed to the agent in the
    // per-run count the delivery pipeline now reads. Record
    // them identically so the simulation carries the signal.
    const runId = (input as { runId?: string }).runId;
    if (runId) {
      const { recordAgentBridgeCall } = await import("@/lib/mcp-execution");
      for (let i = 0; i < 3; i++) recordAgentBridgeCall(runId);
    }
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

function page(phase: SitePhase): string {
  // v2 onward the icon exists; only v1 lacks the file itself
  // (the reference is present in every phase). The dangling
  // anchor is v2's defect; v3 resolves it; v3broken resolves
  // it but drops the script file the page references.
  const anchor =
    phase === "v3" || phase === "v3broken"
      ? '<section id="contactForm"><h2>Request an appointment</h2><p>We reply within one working day.</p></section>'
      : '<section id="termin"><h2>Request an appointment</h2><p>We reply within one working day.</p></section>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Zahnarztpraxis Isar</title>
<link rel="icon" href="favicon.svg">
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Zahnarztpraxis Isar</h1><nav><a href="#contactForm">Contact</a></nav></header>
<main>
<section id="treatments"><h2>Treatments</h2></section>
${anchor}
</main>
<script src="assets/main.js"></script>
</body>
</html>`;
}

function siteFiles(phase: SitePhase): Array<[string, string]> {
  const files: Array<[string, string]> = [
    ["site/index.html", page(phase)],
    ["site/styles.css", "body { font-family: sans-serif; }"],
  ];
  if (phase !== "v3broken")
    files.push([
      "site/assets/main.js",
      "document.addEventListener('DOMContentLoaded', () => { document.body.classList.add('ready'); });",
    ]);
  if (phase !== "v1")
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
        // The late settlement: once the completion pass's
        // re-review has snapshotted the pre-fix state, the fix
        // dispatch settles and the worker's replay checkpoint
        // advances to it — exactly what the terminal re-review
        // (and only a later review) can then snapshot.
        if (
          worker.flipArmed &&
          worker.preFixSnapshotServed &&
          worker.pendingCheckpoint
        ) {
          worker.checkpoint = worker.pendingCheckpoint;
          worker.flipArmed = false;
        }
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
      // this dispatch".
      if (request.dispatchId !== worker.checkpoint) {
        return new Response(JSON.stringify({ error: "snapshot_dispatch_is_not_current" }), {
          status: 409,
        });
      }
      if (
        worker.flipArmed &&
        worker.pendingCheckpoint &&
        request.dispatchId !== worker.pendingCheckpoint
      )
        worker.preFixSnapshotServed = true;
      const files = siteFiles(
        worker.phaseByDispatch.get(request.dispatchId) ?? "v1",
      ).map(([path, content]) => {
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
const conversation = "session_1700000000001";

let root: string;
let dbFile: string;
let infoLog: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-delivery-terminal-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "late-fix";
  scenario.prompts = [];
  worker.checkpoint = null;
  worker.phaseByDispatch = new Map();
  worker.pendingCheckpoint = null;
  worker.flipArmed = false;
  worker.preFixSnapshotServed = false;
  infoLog = [];
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    infoLog.push(args.map(String).join(" "));
  });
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
        trace: { conversationId: conversation, traceId: "req-delivery-terminal" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose final fix settled after the last re-review (cycle 148)", () => {
  it(
    "the one terminal re-review judges the fresh artifact and publishes it, with no further agent call",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + final completion pass — and NO
      // fourth call: the terminal re-review is a review, not
      // a corrective pass.
      expect(scenario.calls).toBe(3);
      expect(scenario.prompts[1]).toContain("did not pass yet");
      expect(scenario.prompts[2]).toContain("still did not pass after a repair pass");
      // The terminal re-review ran, distinctly logged, and its
      // verdict replaced the stale refusal.
      expect(
        infoLog.some((line) => line.includes("terminal re-review outcome=reviewed")),
      ).toBe(true);
      // The finished site was published, reviewed and promoted
      // by the terminal re-review; the recorded failure the
      // earlier refusals left is cleared, and no platform note
      // closes the turn.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
      expect(body).toContain("The clinic site is finished");
      expect(body).not.toContain("Delivery note from Orba");
    },
  );

  it(
    "a terminal re-review that still refuses closes honestly on the terminal verdict, with no further agent call",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "late-broken";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(3);
      // The terminal re-review judged the fresh artifact and
      // refused it on ITS defect (the missing script) — that
      // verdict, not the stale anchor refusal, is the run's
      // recorded failure.
      expect(
        infoLog.some((line) => line.includes("terminal re-review outcome=error:")),
      ).toBe(true);
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
      expect(delivery?.deliveryFailure?.reason).toContain("main.js");
      expect(delivery?.deliveryFailure?.reason).not.toContain("#contactForm");
      expect(body).toContain("Delivery note from Orba");
    },
  );

  it(
    "negative control: an unchanged deliverable earns no terminal re-review and closes exactly as before",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "unchanged";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(3);
      // The terminal check compared fingerprints, found the
      // deliverable byte-identical to the refused state, and
      // did NOT re-run the gates: the refusal on record is the
      // loop's own verdict, untouched.
      expect(
        infoLog.some((line) => line.includes("terminal re-review not triggered")),
      ).toBe(true);
      expect(
        infoLog.some((line) => line.includes("terminal re-review outcome=")),
      ).toBe(false);
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
      expect(delivery?.deliveryFailure?.reason).toContain("#contactForm");
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("could not be published as a new version");
      expect(body).toContain("#contactForm");
    },
  );
});
