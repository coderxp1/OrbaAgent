import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDelivery } from "@/lib/project-worker-artifacts";
import { startProjectDispatch } from "@/lib/project-worker-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

// The Langdock primary path with a scripted agent: the primary call
// finishes real project work (a new completed dispatch appears in
// the worker state DB mid-call, as the bridge tools would leave it)
// and closes with a confident success summary. The platform's own
// snapshot/review machinery runs for real against a worker that is
// not reachable from the test (no SSH config), so the delivery
// check fails even after the repair continuation — the cycle-111
// silent-success shape.
const primaryChat = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({ agentId: "agent-test", agentName: "Test Agent" }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: { onText?: (delta: string) => void }) => {
    primaryChat.calls += 1;
    if (primaryChat.calls === 1) {
      const { startProjectDispatch } = await import("@/lib/project-worker-state");
      const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
      const dispatch = startProjectDispatch(db, {
        tenant: "a",
        owner: "alice",
        conversation: "session_1700000000000",
        run: "run-test",
        request: "dispatch-2",
      });
      dispatch.running();
      dispatch.finish("completed", 0);
      input.onText?.("I built the site. The bakery site is complete and delivered.");
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: {
          text: "I built the site. The bakery site is complete and delivered.",
          narration: "I built the site. ",
          toolCalls: [
            { id: "call-1", name: "project_run_command" },
            { id: "call-2", name: "project_patch_file" },
            { id: "call-3", name: "project_run_command" },
          ],
          toolResults: [],
          finishReason: "stop",
        },
      };
    }
    // The repair continuation: the agent works again and leaves a
    // new completed dispatch (its verification command), exactly as
    // the real repair pass produced a new checkpoint in the
    // incident. The re-review anchors on it — and still cannot
    // snapshot, so the failure stands at close.
    const { startProjectDispatch } = await import("@/lib/project-worker-state");
    const repairDispatch = startProjectDispatch(process.env.ORBA_PROJECT_WORKER_STATE_DB!, {
      tenant: "a",
      owner: "alice",
      conversation: "session_1700000000000",
      run: "run-test",
      request: "dispatch-3",
    });
    repairDispatch.running();
    repairDispatch.finish("completed", 0);
    input.onText?.("I verified everything again. The site is finished and delivered.");
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: {
        text: "I verified everything again. The site is finished and delivered.",
        narration: "I verified everything again. ",
        toolCalls: [{ id: "call-4", name: "project_run_command" }],
        toolResults: [],
        finishReason: "stop",
      },
    };
  },
}));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const conversation = "session_1700000000000";

let root: string;
let dbFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-delivery-failure-"));
  dbFile = join(root, "worker-state.sqlite");
  primaryChat.calls = 0;
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [hash("caller-a")]: { tenantId: "a", userId: "alice" } }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", dbFile);
  // The conversation's project exists before the run, with one
  // completed dispatch (the pre-run state the review compares to).
  const first = startProjectDispatch(dbFile, {
    tenant: "a",
    owner: "alice",
    conversation,
    run: "run-seed",
    request: "dispatch-1",
  });
  first.running();
  first.finish("completed", 0);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("chat run whose delivery check fails after repair (cycle 111)", () => {
  it(
    "closes with the platform delivery note, not the agent's success summary, and records the failure",
    { timeout: 60_000 },
    async () => {
      const response = await POST(
        new Request("https://orbaagent.dev/api/chat", {
          method: "POST",
          headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: "Build a website for a bakery." }],
            trace: { conversationId: conversation, traceId: "req-delivery-failure" },
            intelligence: { profile: "max", reasoning: "medium", context: "automatic" },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const body = await response.text();
      // The agent ran (primary + one repair continuation)...
      expect(primaryChat.calls).toBe(2);
      // ...its success summary is in the stream...
      expect(body).toContain("The bakery site is complete and delivered.");
      // ...but the platform's delivery note closes the turn, with
      // the concrete reason the review produced.
      expect(body).toContain("Delivery note from Orba");
      expect(body).toContain("could not be published as a new version");
      expect(body.indexOf("Delivery note from Orba")).toBeGreaterThan(
        body.indexOf("The bakery site is complete and delivered."),
      );
      // And the failure is a recorded state on the project, so the
      // panel can show it instead of silently serving the old state.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure?.reason).toContain("Private transfer unavailable");
    },
  );
});
