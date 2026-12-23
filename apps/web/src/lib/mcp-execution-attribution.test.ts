import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  projectCapabilitiesEndpoint,
  projectResultSignature,
  projectResultSignatureHeader,
  projectWorkerResultSignature,
} from "@orbaagent/shared/project-worker-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunToken } from "./auth/run-token.js";
import {
  agentBridgeCallCount,
  callMcpExecutionTool,
  clearAgentBridgeCallCount,
} from "./mcp-execution.js";

/**
 * Cycle 152 (DIAG-TOOL-ATTACHMENT): caller attribution.
 *
 * Until this cycle an agent call (platform connection + run
 * token) and a platform-internal call (the chat route's image
 * ingest, raw identity scope, no token) produced identical
 * [MCP] log lines and were indistinguishable in the record —
 * a session whose agent never touched the bridge looked
 * bridge-active whenever the platform ingested its images.
 * These tests pin the distinction: the class is recorded on
 * the dispatch log line, and the per-run count of
 * AGENT-attributed calls — the count the delivery pipeline
 * reads for its engagement classification — is incremented
 * only by run-token calls, never by platform-internal ones.
 * The worker transport is stubbed exactly the way
 * mcp-execution.test.ts stubs it.
 */

const ENV_KEYS = [
  "ORBA_PROJECT_WORKER_ENABLED",
  "ORBA_PROJECT_WORKER_ORIGIN",
  "ORBA_PROJECT_WORKER_KEY_FILE",
  "ORBA_PROJECT_WORKER_STATE_DB",
  "ORBA_PROJECT_WORKER_TENANT",
  "ORBA_PROJECT_WORKER_USER",
  "ORBA_PROJECT_WORKER_PROFILE",
] as const;

let root: string;
let savedEnv: Record<string, string | undefined>;
let infoSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = await mkdtemp(join(tmpdir(), "orba-mcp-attribution-"));
  const key = randomBytes(32);
  const keyFile = join(root, "secret");
  await writeFile(keyFile, key);
  process.env.ORBA_PROJECT_WORKER_ENABLED = "true";
  process.env.ORBA_PROJECT_WORKER_ORIGIN = "https://worker.example";
  process.env.ORBA_PROJECT_WORKER_KEY_FILE = keyFile;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(root, "state.db");
  process.env.ORBA_PROJECT_WORKER_TENANT = "tenant";
  process.env.ORBA_PROJECT_WORKER_USER = "owner";
  delete process.env.ORBA_PROJECT_WORKER_PROFILE;
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");

  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const command = JSON.parse(String(init.body));
    if (String(url) === "https://worker.example" + projectCapabilitiesEndpoint) {
      const payload = JSON.stringify({
        requestId: command.requestId,
        capabilities: { executables: ["node", "ls", "cat", "sh", "bash"], versions: { node: "v22.11.0" } },
      });
      return new Response(payload, {
        headers: { [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, payload).toString("hex") },
      });
    }
    const result = JSON.stringify({
      requestId: command.requestId,
      result: {
        code: command.argv[0] === "cat" ? 0 : 3,
        signal: null,
        stdout: { text: command.argv[0] === "cat" ? "file-body" : "" },
        stderr: { text: command.argv[0] === "cat" ? "" : "boom" },
      },
    });
    return new Response(result, {
      headers: { [projectResultSignatureHeader]: projectResultSignature(key, result).toString("hex") },
    });
  });
  vi.stubGlobal("fetch", transport);
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  infoSpy.mockRestore();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

const PLATFORM = { tenantId: "platform", userId: "platform", platform: true };
const CONVERSATION = "session_1760000000000";

function agentToken(runId: string): string {
  const minted = createRunToken({
    tenantId: "tenant",
    userId: "owner",
    conversationId: CONVERSATION,
    runId,
  });
  if (!minted) throw new Error("run token minting failed in test setup");
  return minted;
}

function loggedLines(): string[] {
  return infoSpy.mock.calls.map((call) => String(call[0]));
}

describe("cycle 152 caller attribution", () => {
  it("counts a run-token call as agent-attributed and logs caller=agent", async () => {
    const runId = "run_attr_agent_1";
    clearAgentBridgeCallCount(runId);
    const result = (await callMcpExecutionTool(PLATFORM, "project_run_command", {
      conversation_id: CONVERSATION,
      argv: ["node", "--test"],
      run_token: agentToken(runId),
    })) as { content: Array<{ text: string }> };
    expect(JSON.parse(result.content[0].text).exitCode).toBe(3);
    expect(agentBridgeCallCount(runId)).toBe(1);
    expect(
      loggedLines().some(
        (line) => line.includes("tool=project_run_command") && line.includes("caller=agent"),
      ),
    ).toBe(true);
  });

  it("accumulates per run and keeps runs apart", async () => {
    const runA = "run_attr_agent_2a";
    const runB = "run_attr_agent_2b";
    clearAgentBridgeCallCount(runA);
    clearAgentBridgeCallCount(runB);
    await callMcpExecutionTool(PLATFORM, "project_run_command", {
      conversation_id: CONVERSATION,
      argv: ["node", "--test"],
      run_token: agentToken(runA),
    });
    await callMcpExecutionTool(PLATFORM, "project_read_file", {
      conversation_id: CONVERSATION,
      path: "index.html",
      run_token: agentToken(runA),
    });
    await callMcpExecutionTool(PLATFORM, "project_run_command", {
      conversation_id: CONVERSATION,
      argv: ["node", "--test"],
      run_token: agentToken(runB),
    });
    expect(agentBridgeCallCount(runA)).toBe(2);
    expect(agentBridgeCallCount(runB)).toBe(1);
  });

  it("never counts the platform's own ingest-shaped calls and logs caller=platform", async () => {
    // The chat route's generated-image ingest shape, verbatim:
    // the raw identity scope, no platform flag, no run token —
    // a project_run_command carrying the curl that copies a
    // generated image into the workspace.
    const runId = "run_attr_platform_1";
    clearAgentBridgeCallCount(runId);
    const result = (await callMcpExecutionTool(
      { tenantId: "tenant", userId: "owner" },
      "project_run_command",
      {
        conversation_id: CONVERSATION,
        argv: ["bash", "-lc", "mkdir -p assets/generated && curl -fsSL https://images.example/x.png -o 'assets/generated/x.png'"],
      },
    )) as { content: Array<{ text: string }>; isError?: boolean };
    expect(JSON.parse(result.content[0].text).exitCode).toBe(3);
    expect(agentBridgeCallCount(runId)).toBe(0);
    expect(
      loggedLines().some(
        (line) => line.includes("tool=project_run_command") && line.includes("caller=platform"),
      ),
    ).toBe(true);
    expect(
      loggedLines().some((line) => line.includes("caller=agent")),
    ).toBe(false);
  });

  it("does not count a platform call whose run token is missing or bound elsewhere", async () => {
    const runId = "run_attr_rejected_1";
    clearAgentBridgeCallCount(runId);
    const noToken = (await callMcpExecutionTool(PLATFORM, "project_run_command", {
      conversation_id: CONVERSATION,
      argv: ["node", "--test"],
    })) as { isError?: boolean };
    expect(noToken.isError).toBe(true);
    // A valid token for this run presented against a DIFFERENT
    // conversation is rejected before attribution: the call was
    // never authorized as this run's agent call.
    const wrongConversation = (await callMcpExecutionTool(PLATFORM, "project_run_command", {
      conversation_id: "session_1760000000099",
      argv: ["node", "--test"],
      run_token: agentToken(runId),
    })) as { isError?: boolean };
    expect(wrongConversation.isError).toBe(true);
    expect(agentBridgeCallCount(runId)).toBe(0);
  });

  it("clearAgentBridgeCallCount resets a run's count", async () => {
    const runId = "run_attr_clear_1";
    await callMcpExecutionTool(PLATFORM, "project_run_command", {
      conversation_id: CONVERSATION,
      argv: ["node", "--test"],
      run_token: agentToken(runId),
    });
    expect(agentBridgeCallCount(runId)).toBe(1);
    clearAgentBridgeCallCount(runId);
    expect(agentBridgeCallCount(runId)).toBe(0);
  });
});
