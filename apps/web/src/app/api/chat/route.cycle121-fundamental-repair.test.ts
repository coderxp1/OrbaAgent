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

// Cycle 121 incident replay (battery attempt 9, build 2,
// session_1796913010553, Part A run_f9c53ef1): the agent laid
// groundwork only — images, a self-hosted font, a stylesheet,
// a script — and the platform's repair pass wrote five page
// fragments into src/ but never assembled them into the
// served page. Both delivery checks found the entry page a
// stub (a bare placeholder comment, no doctype, no <html>) and returned
// incomplete; nothing was published, and the run ended there
// because a run had exactly ONE repair continuation. The very
// next user message completed the same site from the same
// workspace, proving the run's own state was completable.
// The fix: when the after-repair check still returns
// incomplete AND the run has published no version, ONE final
// completion pass runs, assembly-first, bound to the original
// request. The platform's review machinery runs FOR REAL
// here against a fake worker.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "assembles" as "assembles" | "still-stuck" | "repairs" | "capture-lost",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "stub" as "stub" | "fixed",
  checkpoint: null as string | null,
}));

const PRIMARY_FRAGMENT =
  "Groundwork is under way: the photographs, the self-hosted font, the stylesheet and the script are being prepared first.";
const REPAIR_FRAGMENT =
  "Header, footer and treatment fragments are written; the remaining sections come next.";
const FINISHED_SUMMARY =
  "Done. The clinic site is assembled and finished: hero, treatments, team, patient information, the " +
  "appointment request form with the reply-within-one-working-day note, contact and the legal pages are " +
  "all in the served pages, every local reference resolves, and every script parses cleanly.";
const DECLARING_SUMMARY =
  "I combined the fragments I had into the served pages and wired the appointment form, and I checked " +
  "the references twice against the files on disk — but the finished site still isn't in the preview " +
  "yet, so this cannot be called delivered.";
const CAPTURE_LOST_SUMMARY =
  "I rebuilt the fragments and re-checked the workspace state from the file listing; the pages and the " +
  "appointment form are written and the references I could check resolve to real files on disk.";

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
    if (scenario.mode === "capture-lost") {
      // Every pass ends the way the cycle-116 incident did: a
      // verified dispatch, then a final dispatch that fails —
      // deleting the worker's replay checkpoint on its way in —
      // so no review can ever capture the workspace and no
      // artifact is ever published for the store fallback to
      // re-review. Both checks end on the error outcome.
      createDispatch("completed");
      createDispatch("failed");
      worker.checkpoint = null;
      summary = scenario.calls === 1 ? PRIMARY_FRAGMENT : CAPTURE_LOST_SUMMARY;
    } else if (scenario.calls === 1) {
      worker.checkpoint = createDispatch("completed");
      summary = PRIMARY_FRAGMENT;
    } else if (scenario.mode === "repairs") {
      // The first repair pass assembles the site.
      worker.checkpoint = createDispatch("completed");
      worker.phase = "fixed";
      summary = FINISHED_SUMMARY;
    } else if (scenario.calls === 2) {
      // The incident's repair pass: more fragments, still no
      // assembled page — the snapshot's entry stays a stub.
      worker.checkpoint = createDispatch("completed");
      summary = REPAIR_FRAGMENT;
    } else if (scenario.mode === "assembles") {
      // The final completion pass assembles the site.
      worker.checkpoint = createDispatch("completed");
      worker.phase = "fixed";
      summary = FINISHED_SUMMARY;
    } else {
      // The final completion pass works but its own summary
      // still declares the site undelivered.
      worker.checkpoint = createDispatch("completed");
      summary = DECLARING_SUMMARY;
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

function siteFiles(phase: "stub" | "fixed"): Array<[string, string]> {
  const files: Array<[string, string]> = [
    ["site/styles.css", "body { font-family: sans-serif; }"],
    [
      "site/assets/main.js",
      "document.addEventListener('DOMContentLoaded', () => { document.body.classList.add('ready'); });",
    ],
  ];
  if (phase === "stub") {
    // The incident's entry page: a placeholder the agent meant
    // to replace once the fragments were assembled. Not a
    // document at all — the gate's three document problems.
    // (The incident's literal stub was the agent's "@@END@@"
    // chunk marker; since cycle 129 a delivered file carrying
    // that marker is refused at publication, a different and
    // separately-tested outcome, so this fixture uses a
    // marker-free placeholder that exercises the same
    // incomplete-artifact path this cycle is about.)
    files.push(["site/index.html", "<!-- assembled page goes here -->"]);
  } else {
    files.push(["site/index.html", page]);
    files.push([
      "site/favicon.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#0e6b5c"/></svg>',
    ]);
  }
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle121-fundamental-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "assembles";
  scenario.prompts = [];
  worker.phase = "stub";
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
        trace: { conversationId: conversation, traceId: "req-cycle121-fundamental" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run still incomplete after the repair pass with nothing published (cycle 121)", () => {
  it(
    "grants ONE final completion pass, assembly-first and bound to the original request; an assembled site closes published",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + exactly ONE final completion pass.
      expect(scenario.calls).toBe(3);
      // The first repair prompt is the standing one.
      expect(scenario.prompts[1]).toContain("did not pass yet");
      // The completion pass is assembly-first, quotes the
      // after-repair problems, and binds the agent to the
      // original request's deliverable.
      expect(scenario.prompts[2]).toContain("final completion pass");
      expect(scenario.prompts[2]).toContain("Assemble the complete site FIRST");
      expect(scenario.prompts[2]).toContain("Missing <!doctype html>");
      expect(scenario.prompts[2]).toContain(
        "Build a complete website for Zahnarztpraxis Isar",
      );
      // The assembled summary closes the turn; no platform note.
      expect(body).toContain("The clinic site is assembled and finished");
      expect(body).not.toContain("Delivery note from Orba");
      // Three recorded artifacts (the stub twice, then the
      // assembled site); the newest is reviewed and promoted,
      // and no failure is recorded.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(3);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "a completion pass that still does not deliver gets no third pass and closes with the platform note",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "still-stuck";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + completion pass — and no more.
      expect(scenario.calls).toBe(3);
      // The declaring summary stands, but the platform note is
      // the last word (the cycle-116 honest close: the shared
      // budget is spent and the delivery has not passed, so no
      // finish continuation follows).
      expect(body).toContain("isn't in the preview yet");
      expect(body).toContain("Delivery note from Orba");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("isn't in the preview yet"),
      );
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      // The three captured snapshots are all recorded, none
      // promoted; the failure is on the project's record.
      expect(delivery?.versions).toHaveLength(3);
      expect(delivery?.currentPreview).toBeNull();
      expect(delivery?.deliveryFailure?.reason).toContain("isn't in the preview");
    },
  );

  it(
    "a repair pass that already delivers gets no completion pass",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "repairs";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(2);
      expect(body).toContain("The clinic site is assembled and finished");
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      // The stub artifact from the first check plus the
      // reviewed delivery the repair produced.
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "a capture failure after the repair pass (error outcome, not incomplete) gets no completion pass",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "capture-lost";
      const response = await sendChat();
      expect(response.status).toBe(200);
      await response.text();
      // Primary + repair only: the fundamental gate is scoped
      // to the concrete incompleteness verdict, not to capture
      // errors (which keep their standing recorded-failure
      // close).
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts).toHaveLength(2);
      expect(scenario.prompts[1]).toContain("could not capture the workspace");
    },
  );
});
