import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchProjectOverSsh } from "@/lib/project-worker-ssh";
import { startProjectDispatch } from "@/lib/project-worker-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

// Cycle 117 incident replay (battery attempt 5 build 3,
// session_1796888052698, Kissa Sora): the build completed and
// delivered, the primary call ended with tool work but no
// closing answer, and the platform's single wrap-up call failed
// with LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503. The run closed on
// the last-resort platform sentence and the agent's summary was
// lost. The wrap-up is summary-only, so the route now retries it
// with bounded backoff on transient provider failures.
const scenario = vi.hoisted(() => ({
  calls: 0,
  wrapAttempts: 0,
  mode: "recover" as "recover" | "persistent" | "unauthorized",
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  checkpoint: null as string | null,
}));

const WRAP_SUMMARY =
  "The Kissa Sora site is finished: menu, story, ceremony bookings, gallery and visit information are " +
  "all in the served page, and the delivery check passed.";
const LAST_RESORT = "did not leave a written summary";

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
    if (scenario.calls === 1) {
      // Primary call: real tool work, and text that is ALL
      // working narration — no closing segment, so the platform
      // requests the wrap-up.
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
      const narration = "Building the tea house site: menu, story, ceremony bookings, gallery. ";
      input.onText?.(narration);
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: {
          text: narration,
          narration,
          toolCalls: [
            { id: "call-1-1", name: "project_patch_file" },
            { id: "call-1-2", name: "project_run_command" },
            { id: "call-1-3", name: "project_read_file" },
          ],
          toolResults: [],
          finishReason: "stop",
        },
      };
    }
    // Wrap-up attempts.
    scenario.wrapAttempts += 1;
    if (scenario.mode === "persistent") {
      throw providerError("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503");
    }
    if (scenario.mode === "unauthorized") {
      throw providerError("LANGDOCK_AGENT_API_UNAUTHORIZED");
    }
    if (scenario.wrapAttempts === 1) {
      throw providerError("LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503");
    }
    input.onText?.(WRAP_SUMMARY);
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: { text: WRAP_SUMMARY, toolCalls: [], toolResults: [], finishReason: "stop" },
    };
  },
}));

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
      const files: Array<[string, string]> = [
        [
          "site/index.html",
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Kissa Sora</title>' +
            '<link rel="stylesheet" href="styles.css"></head><body><h1>Kissa Sora</h1>' +
            '<script src="assets/main.js"></script></body></html>',
        ],
        ["site/styles.css", "body { font-family: Georgia, serif; }"],
        ["site/assets/main.js", "document.body.classList.add('ready');"],
      ];
      const body = JSON.stringify({
        requestId: request.requestId,
        taskId: request.taskId,
        tenantId: request.tenantId,
        dispatchId: request.dispatchId,
        files: files.map(([path, content]) => {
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
  root = await mkdtemp(join(tmpdir(), "chat-wrap-up-retry-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.wrapAttempts = 0;
  scenario.mode = "recover";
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
              "Build a complete website for Kissa Sora, a tea house in Kyoto, with a menu, our story, tea ceremony bookings, a gallery, and visit information.",
          },
        ],
        trace: { conversationId: conversation, traceId: "req-wrap-up-retry" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("wrap-up summary call transient failure (cycle 117)", () => {
  it(
    "a 503 on the first wrap-up attempt is retried and the agent's summary closes the run",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.wrapAttempts).toBe(2);
      expect(body).toContain("The Kissa Sora site is finished");
      expect(body).not.toContain(LAST_RESORT);
    },
  );

  it(
    "a persistent 503 exhausts the bounded retry and the run closes exactly as before, on the last-resort sentence",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "persistent";
      const response = await sendChat();
      expect(response.status).toBe(200);
      const body = await response.text();
      // Initial attempt + two retries, no more.
      expect(scenario.wrapAttempts).toBe(3);
      expect(body).toContain(LAST_RESORT);
      expect(body).not.toContain("The Kissa Sora site is finished");
    },
  );

  it("a non-transient wrap-up failure is not retried", { timeout: 60_000 }, async () => {
    scenario.mode = "unauthorized";
    const response = await sendChat();
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(scenario.wrapAttempts).toBe(1);
    expect(body).toContain(LAST_RESORT);
  });
});
