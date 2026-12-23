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

// Cycle 112 incident replay (battery restart build 2,
// session_1796865026060): the project keeps a src/ → site/
// structure. The agent edits the source and the served assets but
// never regenerates the served page, so the requested appointment
// section never reaches the preview. The platform's snapshot /
// review machinery runs FOR REAL here — a fake worker answers the
// signed checkpoint and snapshot requests — and faithfully
// promotes a new version, exactly as it did in the incident. The
// only thing that can catch the failure is the agent's own
// closing summary, which declares the work unfinished.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "finishes" as "finishes" | "still-incomplete",
  prompts: [] as string[],
  // The run id the route hands the pipeline, captured from the
  // primary call so the fixture's dispatches carry the run's own
  // id — exactly as production labels them (project-worker-tool
  // starts every dispatch with run = the agent run id). The
  // delivery-state derivation keys on that identity (WS10).
  runId: null as string | null,
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "stale" as "stale" | "rebuilt",
  checkpoint: null as string | null,
}));

const INCIDENT_SUMMARY =
  "The appointment-request section is built in the source file, but it isn't in the preview yet: " +
  "the preview was not rebuilt from the updated source. Steps are needed to finish: rebuild the page " +
  "from the updated source, add the new script, and verify the served page.";
const CLEAN_SUMMARY =
  "Done. I rebuilt the served page from the updated source, and the appointment section is now in " +
  "the preview — the form, the note that we reply within one working day, and the new script are all " +
  "in the served page. The delivery check passed and this version is the current preview.";
const STILL_INCOMPLETE_SUMMARY =
  "I regenerated most of the page, but the appointment section still isn't in the preview yet — " +
  "the build step for the served page did not run. It still needs to be rebuilt before the change shows.";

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
    runId?: string;
  }) => {
    if (input.runId) scenario.runId = input.runId;
    scenario.calls += 1;
    scenario.prompts.push(input.history.at(-1)?.text ?? "");
    const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
    const dispatchId = randomUUID();
    const dispatch = startProjectDispatch(db, {
      tenant: "a",
      owner: "alice",
      conversation: "session_1700000000000",
      run: scenario.runId ?? "run-test",
      request: dispatchId,
    });
    dispatch.running();
    dispatch.finish("completed", 0);
    worker.checkpoint = dispatchId;
    const summary =
      scenario.calls === 1
        ? INCIDENT_SUMMARY
        : scenario.mode === "finishes"
          ? CLEAN_SUMMARY
          : STILL_INCOMPLETE_SUMMARY;
    if (scenario.calls > 1) worker.phase = "rebuilt";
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

const page = (withSection: boolean) => `<!doctype html>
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
${withSection ? '<section id="termin"><h2>Request an appointment</h2><p>We reply within one working day.</p></section>' : ""}
</main>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "stale" | "rebuilt"): Array<[string, string]> {
  return [
    ["src/index.full.html", page(true)],
    ["site/index.html", page(phase === "rebuilt")],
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
  root = await mkdtemp(join(tmpdir(), "chat-declared-incomplete-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "finishes";
  scenario.prompts = [];
  scenario.runId = null;
  worker.phase = "stale";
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
              "Add an online appointment-request section with a simple form, and a note that you reply within one working day.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-declared-incomplete" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose agent declares its own delivery incomplete (cycle 112)", () => {
  it(
    "sends the agent back once with its own remaining steps; a clean finish closes normally with the new version",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly ONE finish continuation.
      expect(scenario.calls).toBe(2);
      // The continuation prompt quotes the agent's own declared
      // remaining steps back to it.
      expect(scenario.prompts[1]).toContain("isn't in the preview yet");
      expect(scenario.prompts[1]).toContain("needed to finish");
      expect(scenario.prompts[1]).toContain("served page");
      // The clean summary closes the turn; no platform note.
      expect(body).toContain("appointment section is now in");
      expect(body).not.toContain("Delivery note from Orba");
      // Two versions were promoted (the stale one, then the
      // rebuilt one); the newest is reviewed and no delivery
      // failure is recorded.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "still declaring incompleteness after the continuation closes with the platform note and a recorded failure",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "still-incomplete";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Still only ONE continuation — no loop.
      expect(scenario.calls).toBe(2);
      // The agent's partial-success framing is present but is NOT
      // the last word: the platform note closes the turn.
      expect(body).toContain("still isn't in the preview yet");
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("the requested change could not be completed");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("still isn't in the preview yet"),
      );
      // And the declaration is a recorded state on the project,
      // with the agent's own declaration as the reason. It is
      // recorded as a verification observation, not a
      // publication failure: this run's own review promoted the
      // rebuilt version as the current preview, so the panel
      // must not claim the changes could not be published over
      // it (WS10 panel truthfulness, ChatGPT reply #28). The
      // platform note above still closes the turn — the agent's
      // summary is never the last word.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure).toBeNull();
      expect(delivery?.deliveryObservation?.reason).toContain("isn't in the preview");
    },
  );
});
