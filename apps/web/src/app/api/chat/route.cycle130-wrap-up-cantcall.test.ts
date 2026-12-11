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

// Cycle 130 incident replay (battery attempt 14, build 1,
// session_1796994996854): the same run shape as the cycle-129
// replay — the agent built a site, left NO closing answer of
// its own, the delivery check passed and promoted the
// version, and the platform's wrap-up described the published
// site. But this wrap-up's declaration was one no detector
// could see: it opened "I can't call this finished." Cycle
// 129 routes the wrap-up's closing through the declared-
// incompleteness detectors; cycle 130 teaches those detectors
// the refusal-to-call-it-finished form. The fixture site
// passes every static gate in both phases and the wrap-up's
// ONLY declaration is that one sentence — the rest of its
// text describes the published site without declaring
// anything — so the completion pass below can only have been
// engaged by the new pattern.
const scenario = vi.hoisted(() => ({
  calls: 0,
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "initial" as "initial" | "fixed",
  checkpoint: null as string | null,
}));

const WRAP_UP_CANT_CALL =
  "The Costa Azul site is published and this version is the current preview: lessons with prices, " +
  "the four instructors, the gallery and the visit and contact sections are all in the served page. " +
  "I can't call this finished.";
const FINISHED_SUMMARY =
  "Done. The testimonials section is written with three student quotes, the gallery captions name " +
  "the students, and the finished site is the current preview: every section from the original " +
  "request is in the served page and every local reference resolves.";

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
      // The wrap-up call (summary-only). Its only declaration
      // of incompleteness is the can't-call sentence.
      text = narration + WRAP_UP_CANT_CALL;
    } else {
      // The wrap-up completion pass finishes the site.
      worker.checkpoint = createDispatch("completed");
      worker.phase = "fixed";
      text = narration + FINISHED_SUMMARY;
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle130-wrapup-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.prompts = [];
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
        trace: { conversationId: conversation, traceId: "req-cycle130-wrapup" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("wrap-up whose only declaration is “I can't call this finished” (cycle 130)", () => {
  it(
    "engages exactly ONE wrap-up completion pass via the cycle-129 routing and republishes the finished site",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + wrap-up + exactly one completion pass. The
      // pass exists only because the wrap-up's can't-call
      // sentence now fires the declared-incompleteness
      // detector the cycle-129 routing judges it with.
      expect(scenario.calls).toBe(3);
      // The pass prompt quotes the wrap-up's own declaration
      // back and names the state honestly.
      expect(scenario.prompts[2]).toContain("ALREADY published as the current preview");
      expect(scenario.prompts[2]).toContain("I can't call this finished");
      // The finished summary closes the turn; no platform note.
      expect(body).toContain("The testimonials section is written with three student quotes");
      expect(body).not.toContain("Delivery note from Orba");
      // Two versions: the incident's published one and the
      // pass's completed one, which is reviewed, promoted,
      // and carries no failure record.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );
});
