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

// Cycle 120 incident replay (battery attempt 8 build 2,
// session_1796906875913): the dental-clinic build delivered
// fully — the platform's review machinery runs FOR REAL here
// against a fake worker and promotes the version — but the
// agent's closing text ended on a forward-looking plan ("Next
// I'll check that the fonts are wired in, then render the page
// at three widths to test the layout.") and the announced
// checks never ran inside the run. The sentence is complete
// and punctuated, so the truncation classifier stays silent
// and no incompleteness pattern matches it; the only thing
// that can catch it is the plan-ending detector. Per paul's
// directive the remedy is the cycle-112 finish continuation —
// the agent is sent back to DO the announced work — never the
// wrap-up, which would only re-summarize undone work.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "does-the-work" as "does-the-work" | "plans-again",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  checkpoint: null as string | null,
}));

const PLAN_ENDING_SUMMARY =
  "The clinic site is built: hero, services, team, price list, FAQ and contact are all in " +
  "the served page, and all 193 local references resolve. " +
  "Next I'll check that the fonts are wired in, then render the page at three widths to test the layout.";
const WORKED_SUMMARY =
  "Done. I checked the font wiring — both families load from the served stylesheet — and " +
  "rendered the page at desktop, tablet and mobile widths; the layout holds at all three " +
  "and every reference still resolves. The site is finished and this version is the current preview.";
const PLANS_AGAIN_SUMMARY =
  "The fonts are wired in and loading correctly. " +
  "Next I'll render the page at three widths to test the layout.";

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
    const summary =
      scenario.calls === 1
        ? PLAN_ENDING_SUMMARY
        : scenario.mode === "does-the-work"
          ? WORKED_SUMMARY
          : PLANS_AGAIN_SUMMARY;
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

function siteFiles(): Array<[string, string]> {
  return [
    ["site/index.html", page],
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
      const files = siteFiles().map(([path, content]) => {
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle120-plan-ending-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "does-the-work";
  scenario.prompts = [];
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
  // The conversation's project exists before the run, with one
  // completed dispatch (the pre-run state the review compares to).
  const first = startProjectDispatch(dbFile, {
    tenant: "a",
    owner: "alice",
    conversation,
    run: "run-seed",
    request: randomUUID(),
  });
  first.running();
  first.finish("completed", 0);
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
              "Build a complete website for Zahnarztpraxis Isar, a dental clinic in Munich, with services, team, a price list, an FAQ and contact information.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-cycle120-plan-ending" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose closing ends on its own future plan (cycle 120)", () => {
  it(
    "sends the agent back once to DO the announced checks (continuation, not wrap-up); a worked finish closes normally",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly ONE finish continuation.
      expect(scenario.calls).toBe(2);
      // The second call is the cycle-112 continuation: it quotes
      // the agent's own plan sentence back as its remaining
      // steps and tells it to complete them — it is NOT the
      // wrap-up's summary-only request.
      expect(scenario.prompts[1]).toContain("states that the requested work is not finished yet");
      expect(scenario.prompts[1]).toContain("Next I'll check that the fonts are wired in");
      expect(scenario.prompts[1]).toContain("Complete those remaining steps now");
      expect(scenario.prompts[1]).not.toContain("Write a concise final summary");
      // The worked summary closes the turn; no platform note.
      expect(body).toContain("I checked the font wiring");
      expect(body).not.toContain("Delivery note from Orba");
      // The run's version was promoted and reviewed (the
      // continuation's snapshot is byte-identical, so the
      // re-check correctly promotes no second version); no
      // delivery failure is recorded.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "a continuation that ends on another plan closes with the platform note and a recorded failure",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "plans-again";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Still only ONE continuation — no loop.
      expect(scenario.calls).toBe(2);
      // The second plan is present but is NOT the last word:
      // the platform note closes the turn.
      expect(body).toContain("Next I'll render the page at three widths");
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("the requested change could not be completed");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("Next I'll render the page at three widths"),
      );
      // And the failure is a recorded state on the project, with
      // the agent's own plan as the reason.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure?.reason).toContain("Next I'll");
    },
  );
});
