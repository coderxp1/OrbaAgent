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

// Cycle 129 incident replay (battery attempt 14, build 1,
// session_1796994996854, run_d5ca3c65): the agent built a
// site, left NO closing answer of its own, and the delivery
// check passed and promoted the version. The platform's
// wrap-up — requested because the closing was missing — then
// stated plainly that the published site was unfinished.
// Nothing recovered it: the declared-incompleteness judgment
// runs on the segment the run itself left (empty here), the
// repair loop keys on the review outcome ("reviewed"), and
// the honest-close record keys on the same pre-wrap-up
// judgment, so the run closed as an unqualified success.
// The fix: the wrap-up's closing is judged with the same
// detectors, and when this run promoted the version the
// wrap-up describes, ONE completion pass runs under its own
// allowance; if the work still stands declared unfinished,
// the close records it and the platform note says the
// published version is unfinished. The review machinery runs
// FOR REAL here against a fake worker; the fixture site
// passes every static gate in both phases — the ONLY signal
// of incompleteness is the agent's own declaration, which is
// exactly the gap this cycle closes.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "cures" as "cures" | "still-declaring" | "complete-wrap-up",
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
  phase: "initial" as "initial" | "fixed",
  checkpoint: null as string | null,
}));

const WRAP_UP_DECLARING =
  "The site is published and this version is the current preview, but the website is still incomplete: " +
  "the testimonials section from the original request was never written, and the gallery still shows " +
  "placeholder captions instead of the students' names.";
const WRAP_UP_COMPLETE =
  "Done. The Costa Azul site is complete and published: lessons with prices, the four instructors, " +
  "the gallery, testimonials and the visit and contact sections are all in the served page, every " +
  "local reference resolves, and the layout was checked at desktop and phone widths.";
const FINISHED_SUMMARY =
  "Done. The testimonials section is written with three student quotes, the gallery captions name " +
  "the students, and the finished site is the current preview: every section from the original " +
  "request is in the served page and every local reference resolves.";
const STILL_DECLARING =
  "I wrote the testimonials section and published the update, but the website is still incomplete: " +
  "the gallery captions are still placeholders, so I cannot call the gallery finished.";

function createDispatch(outcome: "completed" | "failed"): string {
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
    runId?: string;
  }) => {
    if (input.runId) scenario.runId = input.runId;
    scenario.calls += 1;
    scenario.prompts.push(input.history.at(-1)?.text ?? "");
    const narration = "Working on the surf school site. ";
    let text: string;
    if (scenario.calls === 1) {
      // The incident's primary run: real work, a completed
      // dispatch — and NO closing answer at all (the result
      // is working narration only), which is what sends the
      // run to the wrap-up.
      worker.checkpoint = createDispatch("completed");
      text = narration;
    } else if (scenario.calls === 2) {
      // The wrap-up call (summary-only).
      text =
        narration +
        (scenario.mode === "complete-wrap-up" ? WRAP_UP_COMPLETE : WRAP_UP_DECLARING);
    } else if (scenario.mode === "cures") {
      // The wrap-up completion pass finishes the site.
      worker.checkpoint = createDispatch("completed");
      worker.phase = "fixed";
      text = narration + FINISHED_SUMMARY;
    } else {
      // The completion pass publishes an update but its own
      // summary still declares the site incomplete.
      worker.checkpoint = createDispatch("completed");
      text = narration + STILL_DECLARING;
    }
    input.onText?.(text);
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: {
        text,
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

const page = (testimonials: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Costa Azul Surf School</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<nav><a href="#lessons">Lessons</a><a href="#instructors">Instructors</a><a href="#gallery">Gallery</a><a href="#visit">Visit</a></nav>
<main>
<section id="lessons"><h2>Lessons</h2><p>Group lesson, 90 minutes, €45.</p></section>
<section id="instructors"><h2>Instructors</h2><p>Four instructors.</p></section>
<section id="gallery"><h2>Gallery</h2><p>Morning sessions at Costa da Caparica.</p></section>
${testimonials ? `<section id="testimonials"><h2>Testimonials</h2><blockquote>Best week of my year.</blockquote></section>\n` : ""}<section id="visit"><h2>Visit</h2><p>Lisbon, by the ferry.</p></section>
</main>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "initial" | "fixed"): Array<[string, string]> {
  return [
    ["site/index.html", page(phase === "fixed")],
    ["site/styles.css", "body { font-family: sans-serif; } .hero { display: grid; }"],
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle129-wrapup-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "cures";
  scenario.prompts = [];
  scenario.runId = null;
  worker.phase = "initial";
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
              "Build a complete website for Costa Azul Surf School, a surf school in Lisbon, with lessons, instructors, a gallery, testimonials and visit and contact sections.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-cycle129-wrapup" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("wrap-up summary declaring the published delivery incomplete (cycle 129)", () => {
  it(
    "engages exactly ONE completion pass and republishes when the pass completes the site",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + wrap-up + exactly one completion pass.
      expect(scenario.calls).toBe(3);
      // The pass prompt names the state honestly: the version
      // it must fix is already the published preview, and it
      // quotes the wrap-up's own declared remaining work.
      expect(scenario.prompts[2]).toContain("ALREADY published as the current preview");
      expect(scenario.prompts[2]).toContain("the website is still incomplete");
      // The finished summary closes the turn; no platform note.
      expect(body).toContain("The testimonials section is written with three student quotes");
      expect(body).not.toContain("Delivery note from Orba");
      // Two versions: the incident's incomplete one and the
      // pass's completed one, which is reviewed, promoted,
      // and carries no failure record.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "a completion pass that still declares incompleteness gets no second pass and closes honestly with a truthful delivery note",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "still-declaring";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + wrap-up + ONE pass — never a loop.
      expect(scenario.calls).toBe(3);
      // The note is the last word and tells the truth about
      // the state: published, current preview, unfinished.
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("was published and is the current preview");
      expect(body).toContain("reports the published site as unfinished");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("the website is still incomplete"),
      );
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      // The version stands published (publication is never
      // forced or withdrawn), and the self-report is on record —
      // as a verification observation on the published version,
      // not as a publication failure: this run promoted the
      // current preview and the pass left nothing unpublished,
      // so the panel must not claim the changes could not be
      // published over the version this run published (WS10
      // panel truthfulness, ChatGPT reply #28; battery A23-3).
      expect(delivery?.currentPreview).not.toBeNull();
      expect(delivery?.deliveryFailure).toBeNull();
      expect(delivery?.deliveryObservation?.reason).toContain("published site as unfinished");
    },
  );

  it(
    "a complete wrap-up engages nothing: no pass, no note, no failure record",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "complete-wrap-up";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + wrap-up only.
      expect(scenario.calls).toBe(2);
      expect(body).toContain("The Costa Azul site is complete and published");
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );
});
