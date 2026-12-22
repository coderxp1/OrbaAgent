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
// session_1796913010553, Part B run_9661474b): the
// modification run completed and published the whole site —
// review incomplete → repair → reviewed, version promoted —
// but produced NO final summary at all. Its only text was a
// running progress log whose last line announced the next
// verification step ("I'll inject a measurement script into
// temporary copies and read the results at three widths.").
// Two gaps met there: (1) the cycle-120 plan-ending detector
// required a time word (next/now/then) beside the future
// verb, so the bare "I'll …" opener matched nothing; (2) even
// a detected plan could not have taken the finish
// continuation, because the repair pass had already spent
// the run's shared one-continuation budget — and the
// cycle-119 truncation classifier correctly stayed silent on
// a complete, punctuated sentence, so no wrap-up was
// requested either. The run simply ended. The fixes: the
// detector also accepts the bare first-person future opener
// (user-conditional offers excluded), and the finish
// continuation may still run — once — when the repair spent
// the budget but the delivery review PASSES: the announced
// work is then a different defect from the one the repair
// addressed. When the delivery has not passed, the budget
// stands and the cycle-116 honest close owns the ending.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "plans" as "plans" | "clean",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "broken" as "broken" | "fixed",
  checkpoint: null as string | null,
}));

const PRIMARY_TEXT =
  "Building the clinic site now: assembling the pages, the sections and the appointment request form.";
const REPAIR_PLAN_SUMMARY =
  "The appointment section is in the served page with the full form and the reply-within-one-working-day " +
  "note, and the whole site is assembled. " +
  "I'll inject a measurement script into temporary copies and read the results at three widths.";
const REPAIR_CLEAN_SUMMARY =
  "The appointment section is in the served page with the full form and the reply-within-one-working-day " +
  "note; the whole site is assembled, every local reference resolves to a real file, and this version " +
  "is the current preview.";
const WORKED_SUMMARY =
  "Done. I copied the site into temporary pages, injected the measurement script and read the layout at " +
  "desktop, tablet and mobile widths — nothing overlaps, the form stays usable, and every reference " +
  "still resolves. The site is finished and this version is the current preview.";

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
    if (scenario.calls === 1) {
      worker.checkpoint = createDispatch("completed");
      summary = PRIMARY_TEXT;
    } else if (scenario.calls === 2) {
      // The repair pass finishes the site (the document is
      // completed, the re-check will pass) — but in "plans"
      // mode its text ends on the announced measurement step
      // instead of a summary.
      worker.checkpoint = createDispatch("completed");
      worker.phase = "fixed";
      summary = scenario.mode === "plans" ? REPAIR_PLAN_SUMMARY : REPAIR_CLEAN_SUMMARY;
    } else {
      // The finish continuation does the announced work.
      worker.checkpoint = createDispatch("completed");
      summary = WORKED_SUMMARY;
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

// The pre-repair page: every reference resolves (so the
// publication gate accepts the snapshot), but the document
// is unfinished — no closing </html> — so the deterministic
// review returns a true "incomplete", exactly the incident's
// first-check outcome for Part B.
const brokenPage = page.replace("\n</html>", "");

function siteFiles(phase: "broken" | "fixed"): Array<[string, string]> {
  return [
    ["site/index.html", phase === "fixed" ? page : brokenPage],
    ["site/styles.css", "body { font-family: sans-serif; }"],
    [
      "site/assets/main.js",
      "document.addEventListener('DOMContentLoaded', () => { document.body.classList.add('ready'); });",
    ],
  ];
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle121-plan-after-repair-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "plans";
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
              "Add an online appointment-request section with a form, and note that we reply within one working day.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-cycle121-plan-after-repair" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose post-repair closing ends on a bare plan after a passed review (cycle 121)", () => {
  it(
    "sends the agent back once to DO the announced step even though the repair spent the budget; a worked finish closes normally",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + exactly ONE finish continuation.
      expect(scenario.calls).toBe(3);
      // The repair prompt ran first (the delivery was broken).
      expect(scenario.prompts[1]).toContain("did not pass yet");
      // The third call is the finish continuation quoting the
      // agent's own plan sentence — not the wrap-up.
      expect(scenario.prompts[2]).toContain("states that the requested work is not finished yet");
      expect(scenario.prompts[2]).toContain("I'll inject a measurement script");
      expect(scenario.prompts[2]).toContain("Complete those remaining steps now");
      expect(scenario.prompts[2]).not.toContain("Write a concise final summary");
      // The worked summary closes the turn; no platform note,
      // no recorded failure — the delivery had passed.
      expect(body).toContain("read the layout at desktop, tablet and mobile widths");
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      // Two recorded artifacts: the incomplete pre-repair
      // page and the reviewed delivery (the finish
      // continuation's identical snapshot manufactures none).
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "a repair that closes with a delivered summary takes no continuation",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "clean";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(2);
      expect(body).toContain("this version is the current preview");
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );
});
