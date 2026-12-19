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

// Cycle 119 incident replays. A worked run's closing segment
// can end mid-sentence while the provider reports finishReason
// "stop": the finalize step only checked whether the segment
// was empty or a short fragment, never how it ended, so no
// wrap-up was requested and the run closed on a narration
// fragment.
//
// Incident 1 (attempt 7 build 1, Costa Azul,
// session_1796900743291, run_bb69b543): the first review came
// back incomplete, the repair continuation fixed the site and
// the re-review passed — but the repair call's own text ended
// "All references resolve. Now a real browser test at
// desktop," and the run closed there. Replay A mirrors that
// sequence: the wrap-up must be requested for the truncated
// repair segment, and its summary closes the run.
//
// Incident 2 (attempt 6 build 2, Zahnarztpraxis Isar,
// session_1796895606691): delivery was fine, but the primary
// call's narrative ended "…Now I'll write the privacy policy
// in sections. That command was over th" — cut mid-word.
// Replays B/C: the wrap-up is requested; when it also comes
// back truncated (B) or fails outright (C), the run closes
// with the platform note instead of the fragment.
const scenario = vi.hoisted(() => ({
  calls: 0,
  prompts: [] as string[],
  mode: "repair-truncates" as "repair-truncates" | "wrap-truncates" | "wrap-fails" | "clean",
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "initial" as "initial" | "verified",
  checkpoint: null as string | null,
}));

const LAST_RESORT = "did not leave a written summary";
const WRAP_SUMMARY =
  "The Costa Azul Surf School site is finished and delivered: lessons with prices, the three " +
  "instructors, a six-photo gallery, visit information and the booking form are all in the served " +
  "page, and the delivery check passed — this version is the current preview.";
// Deliberately over the fragment rule's 200 chars, so the
// control exercises NO wrap-up trigger at all.
const CLEAN_SUMMARY =
  "The Zahnarztpraxis Isar site is finished: services, team, price list, FAQ, imprint and privacy " +
  "policy are all in the served pages, and the delivery check passed. Every section was checked " +
  "against the served page itself before finishing, at desktop and mobile widths.";

// Incident 1's repair segment: long enough that the fragment
// rule (<200 chars) cannot fire — only the truncated-closing
// path can — and ending on the incident's verbatim tail.
const REPAIR_TRUNCATED_SEGMENT =
  "The repair pass is done: the missing hero photograph is generated and referenced, the styles " +
  "compile, and every local reference in the page now resolves to a real file. I checked the " +
  "served page section by section — lessons, instructors, gallery, visit and the booking form " +
  "all render as intended. All references resolve. Now a real browser test at desktop,";
// Incident 2's primary segment, ending on the verbatim tail.
const PRIMARY_TRUNCATED_SEGMENT =
  "The clinic site is assembled: services, team, price list, FAQ and contact are all in the " +
  "served pages, and the imprint page is written and linked from the footer. Impressum is " +
  "closed properly. Now I'll write the privacy policy in sections. That command was over th";
// A wrap-up that itself trails off mid-sentence.
const WRAP_TRUNCATED =
  "The Zahnarztpraxis Isar site is finished: services, team, prices, FAQ and contact are in " +
  "the served page, the imprint is written and the privacy policy is also in place, with";

function providerError(code: string): Error {
  return Object.assign(new Error(code), { code });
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
    const call = scenario.calls;
    const respond = (narration: string, segment: string, toolCount: number) => {
      input.onText?.(narration + segment);
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: {
          text: narration + segment,
          narration,
          toolCalls: Array.from({ length: toolCount }, (_, i) => ({
            id: `call-${call}-${i}`,
            name: "project_run_command",
          })),
          toolResults: [],
          finishReason: "stop",
        },
      };
    };
    if (scenario.mode === "repair-truncates") {
      if (call === 1) {
        // Primary: real tool work; the site it leaves behind is
        // incomplete (a referenced photograph is missing), so
        // the delivery check sends it back once.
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
        return respond(
          "Building the surf school site. ",
          "Lessons, instructors and gallery are drafted.",
          10,
        );
      }
      if (call === 2) {
        // Repair: the site is now complete, but the call's own
        // closing text truncates mid-sentence.
        worker.phase = "verified";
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
        return respond("Repairing the delivery problems. ", REPAIR_TRUNCATED_SEGMENT, 6);
      }
      // Wrap-up.
      return respond("", WRAP_SUMMARY, 0);
    }
    // Incidents 2 / clean control: the primary works against a
    // site that passes its review immediately.
    if (call === 1) {
      worker.phase = "verified";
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
      if (scenario.mode === "clean")
        return respond("Building the clinic site. ", CLEAN_SUMMARY, 10);
      return respond("Building the clinic site. ", PRIMARY_TRUNCATED_SEGMENT, 10);
    }
    // Wrap-up attempts.
    if (scenario.mode === "wrap-fails") throw providerError("LANGDOCK_AGENT_API_UNAUTHORIZED");
    return respond("", WRAP_TRUNCATED, 0);
  },
}));

const page = (complete: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Site</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Site</h1></header>
<main><section><h2>Welcome</h2>${complete ? '<img src="assets/hero.jpg" alt="Hero">' : '<img src="assets/hero.jpg" alt="Hero">'}</section></main>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "initial" | "verified"): Array<[string, string]> {
  const files: Array<[string, string]> = [
    ["site/index.html", page(phase === "verified")],
    ["site/styles.css", "body { font-family: Georgia, serif; }"],
    ["site/assets/main.js", "document.body.classList.add('ready');"],
  ];
  // The initial snapshot references assets/hero.jpg but does not
  // contain it (the incident's unresolved reference); the repair
  // phase serves it.
  if (phase === "verified") files.push(["site/assets/hero.jpg", "fake-jpeg-bytes"]);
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
      const body = JSON.stringify({
        requestId: request.requestId,
        taskId: request.taskId,
        tenantId: request.tenantId,
        dispatchId: request.dispatchId,
        files: siteFiles(worker.phase).map(([path, content]) => {
          const bytes = Buffer.from(content);
          return {
            path,
            base64: bytes.toString("base64"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
        }),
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
  root = await mkdtemp(join(tmpdir(), "chat-cycle119-truncated-closing-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.prompts = [];
  scenario.mode = "repair-truncates";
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
            content: "Build a complete website for my business, with all sections and photography.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-cycle119-truncated-closing" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("chat run whose closing text truncates mid-sentence (cycle 119)", () => {
  it(
    "incident 1 replay: a truncated repair-call closing takes the wrap-up, whose summary closes the run",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + repair + exactly one wrap-up.
      expect(scenario.calls).toBe(3);
      expect(scenario.prompts[2]).toContain("The work for this task is now complete");
      // The wrap-up's summary is in the turn; no platform note.
      expect(body).toContain("The Costa Azul Surf School site is finished and delivered");
      expect(body).not.toContain(LAST_RESORT);
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "incident 2 replay: a truncated primary closing takes the wrap-up; a truncated wrap-up closes on the platform note",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "wrap-truncates";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly one wrap-up (no repair, no continuation).
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain("The work for this task is now complete");
      // The wrap-up's own fragment appears, then the platform
      // note closes the turn — the fragment is not the last word.
      expect(body).toContain("privacy policy is also in place");
      expect(body).toContain(LAST_RESORT);
      expect(body.indexOf(LAST_RESORT)).toBeGreaterThan(
        body.indexOf("privacy policy is also in place"),
      );
    },
  );

  it(
    "incident 2 variant: a truncated primary closing whose wrap-up fails closes on the platform note, not in silence",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "wrap-fails";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(2);
      expect(body).toContain("That command was over th");
      expect(body).toContain(LAST_RESORT);
      expect(body.indexOf(LAST_RESORT)).toBeGreaterThan(body.indexOf("That command was over th"));
    },
  );

  it(
    "control: a complete closing summary takes no wrap-up and no note",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "clean";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(1);
      expect(body).toContain("The Zahnarztpraxis Isar site is finished");
      expect(body).not.toContain(LAST_RESORT);
    },
  );
});
