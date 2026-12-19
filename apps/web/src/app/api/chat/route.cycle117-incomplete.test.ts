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

// Cycle 117 incident replay (battery attempt 5 build 5,
// session_1796891350764, Viña Altamira): the build was complete,
// the snapshot/review machinery promoted it, and the delivered
// page was real — but the agent's own closing summary enumerated
// five unfinished items INSIDE the page: a reservation form with
// no handler (submit just reloads the page), a wine-club form
// with no handler, "Book" buttons not wired to pre-select an
// experience, a footer year not filled in, and no final visual
// check performed. The cycle-112/116 detector patterns all name
// the deliverable's presence in the preview, so none of them
// fired and the run closed as an unqualified success. The fake
// worker below serves a complete, gate-passing site in both
// phases — the review machinery cannot see in-page behaviour —
// so only the widened detector can catch the failure.
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "finishes" as "finishes" | "still-incomplete",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "unwired" as "unwired" | "wired",
  checkpoint: null as string | null,
}));

const INCIDENT_SUMMARY =
  "The Viña Altamira site is built and delivered as a one-page preview with the wines, tours, story and visit sections in place. " +
  "The reservation form has no handler, so pressing 'Send reservation request' just reloads the page. " +
  "The wine-club form also has no handler. " +
  "The 'Book' buttons are not wired to pre-select an experience. " +
  "The footer year is not filled in. " +
  "I did no final visual check at desktop, tablet or mobile widths. " +
  "I did check that every image, stylesheet and script exists and that the script parses.";
const CLEAN_SUMMARY =
  "Done. The reservation form now validates and confirms in the browser, the 'Book' buttons pre-select " +
  "the chosen experience in the form, the footer year is filled in, and I checked the finished page at " +
  "desktop, tablet and mobile widths. The delivery check passed and this version is the current preview.";
const STILL_INCOMPLETE_SUMMARY =
  "I added the handler code to the source, but the reservation form still has no handler in the served " +
  "page, and the 'Book' buttons are still not wired to pre-select an experience.";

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
          : STILL_INCOMPLETE_SUMMARY;
    if (scenario.calls > 1) worker.phase = "wired";
    const narration = "Working on the vineyard site. ";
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

const page = (wired: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Viña Altamira</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Viña Altamira</h1></header>
<main>
<section id="wines"><h2>Our wines</h2></section>
<section id="visit"><h2>Visit</h2>
<form id="reserve" action="mailto:reserve@altamira.example"><label>Experience <input name="experience"></label><button type="submit">Send reservation request</button></form>
</section>
</main>
<footer><p>© <span id="year">${wired ? "2026" : ""}</span> Viña Altamira</p></footer>
<script src="assets/main.js"></script>
</body>
</html>`;

// Stability backlog fixture note: the reservation form carries a
// mailto action. The delivery gate now refuses a form with no
// action and no bound submit handler (validateProjectForms —
// the attempt 13 build 4 gap), so a bare <form> would be
// refused at the gate and this scenario's subject — the
// DETECTOR reading the agent's declared incompleteness — could
// never be reached. A mailto form is the accepted back-end
// caveat shape (the form submits somewhere; there is still no
// in-page handler, which is what the agent's closing declares),
// so every assertion below is unchanged.
function siteFiles(phase: "unwired" | "wired"): Array<[string, string]> {
  const wired = phase === "wired";
  return [
    ["site/index.html", page(wired)],
    ["site/styles.css", "body { font-family: Georgia, serif; }"],
    [
      "site/assets/main.js",
      wired
        ? "document.getElementById('reserve').addEventListener('submit', (event) => { event.preventDefault(); document.body.classList.add('sent'); });"
        : "document.addEventListener('DOMContentLoaded', () => { document.body.classList.add('ready'); });",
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle117-incomplete-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "finishes";
  scenario.prompts = [];
  worker.phase = "unwired";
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
              "Build a complete website for Viña Altamira, a vineyard and winery in Mendoza, Argentina, with our wines and prices, tours and tastings, our story, and visit information.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-cycle117-incomplete" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose agent declares in-page elements non-functional (cycle 117)", () => {
  it(
    "sends the agent back once with its own declared unfinished items; a clean finish closes normally",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly ONE finish continuation.
      expect(scenario.calls).toBe(2);
      // The continuation prompt quotes the agent's own declared
      // in-page failures back to it.
      expect(scenario.prompts[1]).toContain("has no handler");
      expect(scenario.prompts[1]).toContain("just reloads the page");
      expect(scenario.prompts[1]).toContain("not wired to pre-select");
      expect(scenario.prompts[1]).toContain("not filled in");
      // The clean summary closes the turn; no platform note.
      expect(body).toContain("now validates and confirms in the browser");
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(2);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "still declaring in-page failures after the continuation closes with the platform note and a recorded failure",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "still-incomplete";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(2);
      expect(body).toContain("still has no handler in the served");
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("the requested change could not be completed");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("still has no handler in the served"),
      );
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure?.reason).toContain("has no handler");
    },
  );
});
