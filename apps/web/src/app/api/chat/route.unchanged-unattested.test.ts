import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewBridgeArtifact } from "@/lib/bridge-project-review";
import {
  projectDelivery,
  projectDispatchDigestAttestation,
  publishProjectSnapshot,
} from "@/lib/project-worker-artifacts";
import { dispatchProjectOverSsh } from "@/lib/project-worker-ssh";
import { startProjectDispatch } from "@/lib/project-worker-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

// Battery attempt 16 build 2 replay (2026-12-16, diagnosis:
// evidence/BATTERY16-BUILD2-MOD-DIAGNOSIS.md). Run 1 built the
// Munich dental site; it was published, reviewed and promoted
// (seeded below). The modification run then dispatched two
// commands and closed with a confident summary — but the
// workspace the worker serves is byte-identical to the
// published version: the requested appointment section never
// reached the deliverable. Before the fix, the review's
// unchanged-verified shortcut closed that run already-reviewed:
// a success that cleared the delivery-failure record, engaged
// no repair and no honest close, and stranded the run's
// dispatch for reconciliation on every panel load. The
// platform's snapshot / review machinery runs FOR REAL here;
// a fake worker answers the signed checkpoint and snapshot
// requests with the incident's exact behavior (the checkpoint
// names the run's newest dispatch; its snapshot is the
// unchanged site).
const scenario = vi.hoisted(() => ({
  calls: 0,
  mode: "modification" as "modification" | "chat-only",
  prompts: [] as string[],
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  checkpoint: null as string | null,
}));

const MOD_SUMMARY =
  "Done. The appointment-request section with the form and the note that " +
  "we reply within one working day is now on the site.";
const REPAIR_SUMMARY =
  "Done. The appointment section is in the served page and the site is updated.";
const CHAT_ANSWER = "The practice is open Monday to Friday, 8:00 to 18:00.";

function createCompletedDispatch(request: string): string {
  const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
  const dispatch = startProjectDispatch(db, {
    tenant: "a",
    owner: "alice",
    conversation: "session_1700000000000",
    run: "run-test",
    request,
  });
  dispatch.running();
  dispatch.finish("completed", 0);
  return request;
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
    if (scenario.mode === "chat-only") {
      // A plain answer: no tools, no dispatches — the run
      // leaves the delivery state exactly as it found it.
      input.onText?.(CHAT_ANSWER);
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: { text: CHAT_ANSWER, toolCalls: [], toolResults: [], finishReason: "stop" },
      };
    }
    // The modification run and its repair pass both dispatch
    // commands that settle verified — and both leave the
    // worker's served workspace exactly as published.
    let summary: string;
    let narration: string;
    if (scenario.calls === 1) {
      worker.checkpoint = createCompletedDispatch("dispatch-2");
      narration = "Adding the appointment section now. ";
      summary = MOD_SUMMARY;
    } else {
      worker.checkpoint = createCompletedDispatch("dispatch-3");
      narration = "Applying the change to the served page. ";
      summary = REPAIR_SUMMARY;
    }
    input.onText?.(narration + summary);
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: {
        text: narration + summary,
        narration,
        toolCalls: [
          { id: `call-${scenario.calls}-1`, name: "project_run_command" },
          { id: `call-${scenario.calls}-2`, name: "project_run_command" },
        ],
        toolResults: [],
        finishReason: "stop",
      },
    };
  },
}));

const siteFileMap = () =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(
        `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><h1>Zahnarztpraxis Isar</h1></body></html>`,
      ),
    ],
    ["styles.css", Buffer.from("body { margin: 0; }")],
  ]);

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
      // The worker can only snapshot the dispatch its replay
      // checkpoint names; anything else is the unstructured 409
      // the web tier collapses into "Snapshot unavailable for
      // this dispatch".
      if (request.dispatchId !== worker.checkpoint) {
        return new Response(JSON.stringify({ error: "snapshot_dispatch_is_not_current" }), {
          status: 409,
        });
      }
      // The incident's core fact: whatever dispatch is current,
      // the served workspace is the published site, unchanged.
      const files = [...siteFileMap()].map(([path, bytes]) => ({
        path,
        base64: Buffer.from(bytes).toString("base64"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      }));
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
let seedArtifactId: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-unchanged-unattested-"));
  dbFile = join(root, "worker-state.sqlite");
  scenario.calls = 0;
  scenario.mode = "modification";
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
  // Run 1's outcome, seeded: the site was published under
  // dispatch-1, reviewed and promoted; the worker's checkpoint
  // names that dispatch.
  const first = startProjectDispatch(dbFile, {
    tenant: "a",
    owner: "alice",
    conversation,
    run: "run-seed",
    request: "dispatch-1",
  });
  first.running();
  first.finish("completed", 0);
  const scope = { tenant: "a", owner: "alice", project: first.project };
  const artifact = publishProjectSnapshot(dbFile, scope, "dispatch-1", siteFileMap());
  seedArtifactId = artifact.id;
  expect(
    reviewBridgeArtifact(
      dbFile,
      scope,
      { id: artifact.id, dispatch: "dispatch-1" },
      "bridge-run-seed",
    ),
  ).toBe("reviewed");
  worker.checkpoint = "dispatch-1";
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function sendChat(content: string) {
  return POST(
    new Request("https://orbaagent.dev/api/chat", {
      method: "POST",
      headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content }],
        trace: { conversationId: conversation, traceId: "req-unchanged-unattested" },
        intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
      }),
    }),
  );
}

describe("modification run that leaves the delivered site unchanged (attempt 16 build 2)", () => {
  it(
    "engages one repair with the unchanged verdict, then closes honestly with the failure recorded — never as the agent's success",
    { timeout: 60_000 },
    async () => {
      const response = await sendChat(
        "Add an online appointment-request section with a simple form, and a note that you reply within one working day.",
      );
      expect(response.status).toBe(200);
      const body = await response.text();
      // Primary + exactly ONE repair continuation, whose prompt
      // names the actual verdict: the delivered site did not
      // change.
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain("did not pass yet");
      expect(scenario.prompts[1]).toContain("did not change the delivered site");
      // The agent's confident summaries are in the stream...
      expect(body).toContain("is now on the site");
      // ...but the platform's delivery note closes the turn,
      // after them, with the honest reason.
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("the requested change could not be completed in this run");
      expect(body).toContain("did not change the delivered site");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("is now on the site"),
      );
      // The published site is exactly as run 1 left it — one
      // version, still the preview — and the failure is a
      // recorded state on the project.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.versions[0]?.id).toBe(seedArtifactId);
      expect(delivery?.currentPreview).toBe(seedArtifactId);
      expect(delivery?.deliveryFailure?.reason).toContain("did not change the delivered site");
      // Both dispatches the two passes left behind carry the
      // digest attestation, so reconciliation never re-judges
      // them on a later panel load.
      expect(
        projectDispatchDigestAttestation(dbFile, "a", "alice", conversation, "dispatch-2")?.version,
      ).toBe(seedArtifactId);
      expect(
        projectDispatchDigestAttestation(dbFile, "a", "alice", conversation, "dispatch-3")?.version,
      ).toBe(seedArtifactId);
    },
  );

  it(
    "a plain chat turn over the same unchanged project stays a clean answer: no continuation, no note, no record",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "chat-only";
      const response = await sendChat("What are the practice's opening hours?");
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(scenario.calls).toBe(1);
      expect(body).toContain(CHAT_ANSWER);
      expect(body).not.toContain("Delivery note from Orba");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions).toHaveLength(1);
      expect(delivery?.currentPreview).toBe(seedArtifactId);
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );
});
