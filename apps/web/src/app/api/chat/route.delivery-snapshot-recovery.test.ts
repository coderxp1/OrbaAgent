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

// Cycle 150 incident replay (battery attempt 22, build 4,
// session_1797786255303, run_049fa022): the first review
// refuses on a missing "#services" target, the repair pass
// fixes that and the re-review refuses on a second navigation
// defect (the "#top" finding), the final completion pass
// changes the deliverable again — and the re-review of that
// changed deliverable dies on "Snapshot unavailable for this
// dispatch", an infrastructure failure in the review path that
// judged no bytes. The run closed as a delivery failure: the
// cycle-148 terminal re-review could not fire (its trigger is
// a publication-refusal close), and the finished site was
// never authoritatively reviewed. ChatGPT reply #23 approved
// the extension (decision B): the same ONE terminal re-review
// serves a delivery-failure close when the last content review
// refused, the deliverable subsequently changed, and an
// infrastructure failure prevented its authoritative review —
// with the review's own one bounded snapshot recovery (decision
// A) inside it, shared bounded state, and no corrective pass
// after it. The fake worker models the infrastructure failure
// as a window of unstructured 409s on the snapshot endpoint
// (the checkpoint endpoint keeps answering), armed by the
// completion pass.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "build4" as
    | "build4"
    | "build4-stuck"
    | "build4-unchanged"
    | "build4-badsig"
    | "pass-then-infra",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  wrongKey: Buffer.alloc(32, 99),
  checkpoint: null as string | null,
  phaseByDispatch: new Map<string, SitePhase>(),
  snapshotFailuresRemaining: 0,
  corruptSnapshot: false,
}));

type SitePhase = "v1" | "v2" | "v3";

const PRIMARY_FRAGMENT = "Photos are generated and the styles are written; the pages come next.";
const REPAIR_SUMMARY =
  "I added the missing icon, rebuilt the pages and checked every reference in the served files.";
const COMPLETION_SUMMARY =
  "Done. The clinic site is finished: treatments, team, prices, FAQ and the " +
  "appointment form are all in the served page, every reference resolves, " +
  "the icon is in place, and the contact anchor now lands on the form " +
  "section it names.";
const STUCK_SUMMARY =
  "I rebuilt the pages and wired the form, but the finished site still " +
  "isn't in the preview yet.";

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
    } else if (scenario.calls === 2 && scenario.mode === "pass-then-infra") {
      // The repair pass delivers the finished site — but its
      // own closing declares the work unfinished, which sends
      // the run through the cycle-112 finish continuation.
      worker.checkpoint = createDispatch("v3");
      summary = STUCK_SUMMARY;
    } else if (scenario.calls === 2) {
      // The repair pass: the icon now exists, but the page
      // links to a "#contactForm" anchor no element carries
      // (refusal family 2).
      worker.checkpoint = createDispatch("v2");
      summary = REPAIR_SUMMARY;
    } else if (scenario.mode === "pass-then-infra") {
      // The finish continuation's verification work: a further
      // dispatch over the same finished site, while the
      // snapshot endpoint is down for the whole re-review.
      worker.checkpoint = createDispatch("v3");
      worker.snapshotFailuresRemaining = 99;
      summary = COMPLETION_SUMMARY;
    } else {
      // The final completion pass: it fixes the anchor (or, in
      // the unchanged mode, settles a further dispatch over the
      // same refused bytes) — and the snapshot endpoint fails
      // for exactly the three fetches the completion re-review
      // will make (anchor, materialization retry, and the
      // cycle-150 recovery fetch), so that review closes as a
      // delivery failure and only the terminal re-review can
      // judge the fresh artifact.
      worker.checkpoint = createDispatch(
        scenario.mode === "build4-unchanged" ? "v2" : "v3",
      );
      worker.snapshotFailuresRemaining =
        scenario.mode === "build4-stuck" ? 99 : 3;
      if (scenario.mode === "build4-badsig") worker.corruptSnapshot = true;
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
  // anchor is v2's defect; v3 resolves it.
  const anchor =
    phase === "v3"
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
    [
      "site/assets/main.js",
      "document.addEventListener('DOMContentLoaded', () => { document.body.classList.add('ready'); });",
    ],
  ];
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
      // The infrastructure failure window: the snapshot
      // endpoint answers the unstructured 409 the web tier
      // collapses into "Snapshot unavailable for this
      // dispatch", whatever dispatch is named — a lease/auth
      // class failure, not a verdict on any bytes.
      if (worker.snapshotFailuresRemaining > 0) {
        worker.snapshotFailuresRemaining -= 1;
        return new Response(JSON.stringify({ error: "snapshot_dispatch_is_not_current" }), {
          status: 409,
        });
      }
      // The worker can only snapshot the dispatch its replay
      // checkpoint names; anything else is the same 409.
      if (request.dispatchId !== worker.checkpoint) {
        return new Response(JSON.stringify({ error: "snapshot_dispatch_is_not_current" }), {
          status: 409,
        });
      }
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
      // The badsig mode signs with the wrong key once the
      // failure window closes: an integrity failure, which no
      // recovery may retry past or substitute around.
      const signature = createHmac(
        "sha256",
        worker.corruptSnapshot ? worker.wrongKey : worker.key,
      )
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
  root = await mkdtemp(join(tmpdir(), "chat-delivery-snapshot-recovery-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "build4";
  scenario.prompts = [];
  worker.checkpoint = null;
  worker.phaseByDispatch = new Map();
  worker.snapshotFailuresRemaining = 0;
  worker.corruptSnapshot = false;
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
        trace: { conversationId: conversation, traceId: "req-delivery-snapshot-recovery" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

const terminalOutcomeLines = () =>
  infoLog.filter((line) => line.includes("terminal re-review outcome="));

describe("chat run whose final re-review dies on a snapshot infrastructure failure (cycle 150)", () => {
  it(
    "the one terminal re-review judges the fresh artifact and publishes it, with no further agent call and no corrective slot spent on the infrastructure failure",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + final completion pass — and NO
      // fourth call: the infrastructure failure minted no
      // corrective pass, and the terminal re-review is a
      // review, not a pass.
      expect(scenario.calls).toBe(3);
      expect(scenario.prompts[1]).toContain("did not pass yet");
      expect(scenario.prompts[2]).toContain("still did not pass after a repair pass");
      // The delivery-failure eligibility fired, distinctly
      // logged, and exactly one terminal re-review judged the
      // fresh artifact.
      expect(
        infoLog.some((line) =>
          line.includes("delivery-failure close: an infrastructure failure prevented the authoritative review"),
        ),
      ).toBe(true);
      expect(terminalOutcomeLines()).toHaveLength(1);
      expect(terminalOutcomeLines()[0]).toContain("outcome=reviewed");
      // The finished site was published, reviewed and promoted
      // by the terminal re-review; the recorded failure the
      // snapshot error left is cleared, and no platform note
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
    "a snapshot that stays unavailable through the terminal recovery closes once, on the infrastructure failure — never as a content refusal, never recursively",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "build4-stuck";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(3);
      // Exactly one terminal re-review was attempted; its own
      // recovery failing minted no second one.
      expect(terminalOutcomeLines()).toHaveLength(1);
      expect(terminalOutcomeLines()[0]).toContain("error:Snapshot unavailable");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
      // The recorded failure is the infrastructure failure
      // itself — it is not reclassified as the content refusal
      // that preceded it.
      expect(delivery?.deliveryFailure?.reason).toContain("Snapshot unavailable");
      expect(delivery?.deliveryFailure?.reason).not.toContain("Project publication refused");
      expect(body).toContain("Delivery note from Orba");
    },
  );

  it(
    "negative control: a deliverable unchanged since the refusal earns no terminal verdict on the delivery-failure path either",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "build4-unchanged";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(3);
      // The terminal check compared fingerprints, found the
      // deliverable byte-identical to the refused state, and
      // did NOT re-run the gates: the run closes on the
      // standing infrastructure failure.
      expect(
        infoLog.some((line) => line.includes("terminal re-review not triggered")),
      ).toBe(true);
      expect(terminalOutcomeLines()).toHaveLength(0);
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
      expect(delivery?.deliveryFailure?.reason).toContain("Snapshot unavailable");
      expect(body).toContain("Delivery note from Orba");
    },
  );

  it(
    "negative control: a delivery failure whose last content review passed earns no terminal re-review",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "pass-then-infra";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + the cycle-112 finish continuation.
      expect(scenario.calls).toBe(3);
      expect(scenario.prompts[2]).toContain("states that the requested work is not finished yet");
      // The repair's review published the finished site; the
      // finish continuation's re-review then died on the
      // snapshot failure — a delivery failure, but one whose
      // last content review PASSED, so the terminal recovery
      // (which exists to give a refused deliverable its
      // authoritative review) never engages.
      expect(infoLog.some((line) => line.includes("terminal re-review"))).toBe(false);
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure?.reason).toContain(
        "did not pass after the completion pass",
      );
      expect(body).toContain("Delivery note from Orba");
    },
  );

  it(
    "an integrity failure in the terminal review's snapshot is a hard stop: no substitution, nothing published",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "build4-badsig";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(3);
      expect(terminalOutcomeLines()).toHaveLength(1);
      expect(terminalOutcomeLines()[0]).toContain("error:Invalid snapshot signature");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(0);
      expect(delivery?.deliveryFailure?.reason).toContain("Invalid snapshot signature");
      expect(body).toContain("Delivery note from Orba");
    },
  );
});
