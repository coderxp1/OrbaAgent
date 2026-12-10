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

// Cycle 118 incident replay (battery attempt 6 build 3,
// session_1796897496170, Kissa Sora): the build was complete,
// the snapshot/review machinery promoted it, and the delivered
// page was real — but the agent's own closing summary declared
// its VERIFICATION unfinished: the final test run stopped with
// an error after the time-slot step, so form submission, the
// confirmation and navigation from the final version were
// never tested, and the agent could not visually inspect the
// photos itself — only automated checks ran. Cycle 117's
// visual-check patterns are scoped to layout/width subjects
// and no family covered untested interactions, so nothing
// fired and the run closed as an unqualified success. The fake
// worker below serves a complete, gate-passing site in both
// phases — the review machinery cannot see whether the agent
// verified anything — so only the widened detector can catch
// the failure.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "finishes" as "finishes" | "still-unverified",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "initial" as "initial" | "verified",
  checkpoint: null as string | null,
}));

const INCIDENT_SUMMARY =
  "The Kissa Sora tea house site is built and delivered as a one-page preview with the menu, our story, tea ceremony bookings, a gallery and visit information. " +
  "The booking form is not connected to a booking service or email, so guest data is not saved. " +
  "The final test run stopped with an error after the time-slot step, so form submission, the confirmation and navigation from the final version were never tested. " +
  "I could not visually inspect the photos myself; only automated checks ran on them.";
const CLEAN_SUMMARY =
  "Done. I re-ran the full test suite against the final version: form submission, the confirmation and navigation all pass, " +
  "and the test run completed without errors. I also visually inspected the served photographs and the finished page at " +
  "desktop, tablet and mobile widths. The delivery check passed and this version is the current preview.";
const STILL_UNVERIFIED_SUMMARY =
  "I re-ran the checks, but form submission and navigation were still never tested, and I still could not visually inspect the photos.";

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
        ? INCIDENT_SUMMARY
        : scenario.mode === "finishes"
          ? CLEAN_SUMMARY
          : STILL_UNVERIFIED_SUMMARY;
    if (scenario.calls > 1) worker.phase = "verified";
    const narration = "Working on the tea house site. ";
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

const page = (verified: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Kissa Sora</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Kissa Sora</h1></header>
<main>
<section id="menu"><h2>Menu</h2></section>
<section id="story"><h2>Our story</h2></section>
<section id="ceremony"><h2>Tea ceremony</h2>
<form id="book"><label>Date <input name="date" type="date"></label><label>Time <select name="slot"><option>10:30</option><option>13:00</option><option>15:30</option></select></label><button type="submit">Request booking</button></form>
${verified ? '<p id="confirmation">Thank you — your ceremony request is with us.</p>' : ""}
</section>
<section id="gallery"><h2>Gallery</h2></section>
<section id="visit"><h2>Visit</h2></section>
</main>
<footer><p>Kissa Sora, Kyoto</p></footer>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "initial" | "verified"): Array<[string, string]> {
  const verified = phase === "verified";
  return [
    ["site/index.html", page(verified)],
    ["site/styles.css", "body { font-family: Georgia, serif; }"],
    [
      "site/assets/main.js",
      verified
        ? "document.getElementById('book').addEventListener('submit', (event) => { event.preventDefault(); document.getElementById('confirmation').hidden = false; });"
        : "document.getElementById('book').addEventListener('submit', (event) => { event.preventDefault(); document.body.classList.add('sent'); });",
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle118-verification-gap-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "finishes";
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
              "Build a complete website for Kissa Sora, a tea house in Kyoto, Japan, with our menu, our story, tea ceremony bookings, a gallery, and visit information.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-cycle118-verification-gap" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose agent declares its own verification unfinished (cycle 118)", () => {
  it(
    "sends the agent back once with its own declared verification gaps; a clean finish closes normally",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly ONE finish continuation.
      expect(scenario.calls).toBe(2);
      // The continuation prompt quotes the agent's own declared
      // verification gaps back to it.
      expect(scenario.prompts[1]).toContain("stopped with an error");
      expect(scenario.prompts[1]).toContain("never tested");
      expect(scenario.prompts[1]).toContain("could not visually inspect");
      // The clean summary closes the turn; no platform note.
      expect(body).toContain("the test run completed without errors");
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "still declaring verification gaps after the continuation closes with the platform note and a recorded failure",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "still-unverified";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(2);
      expect(body).toContain("were still never tested");
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("the requested change could not be completed");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("were still never tested"),
      );
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure?.reason).toContain("never tested");
    },
  );
});
