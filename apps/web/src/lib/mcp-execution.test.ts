import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  projectCapabilitiesEndpoint,
  projectResultSignature,
  projectResultSignatureHeader,
  projectWorkerResultSignature,
} from "@orbaagent/shared/project-worker-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRunToken } from "./auth/run-token.js";
import { callMcpExecutionTool, isMcpExecutionTool, mcpExecutionTools } from "./mcp-execution.js";

/**
 * Bridge adapter verification: the MCP execution tools must list
 * only for the configured execution owner, dispatch through the
 * real signed worker protocol, and propagate exit codes and
 * output faithfully. The worker transport is stubbed exactly the
 * way project-worker-tool.test.ts stubs it.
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

beforeEach(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = await mkdtemp(join(tmpdir(), "orba-mcp-bridge-"));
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

  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const command = JSON.parse(String(init.body));
    if (String(url) === "https://worker.example" + projectCapabilitiesEndpoint) {
      const payload = JSON.stringify({
        requestId: command.requestId,
        capabilities: { executables: ["node", "ls", "cat", "sh"], versions: { node: "v22.11.0" } },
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
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

it("lists execution tools only for the configured owner", () => {
  expect(mcpExecutionTools({ tenantId: "tenant", userId: "owner" })).toHaveLength(6);
  expect(mcpExecutionTools({ tenantId: "tenant", userId: "someone-else" })).toHaveLength(0);
  expect(isMcpExecutionTool("project_run_command")).toBe(true);
  expect(isMcpExecutionTool("project_write_file")).toBe(true);
  expect(isMcpExecutionTool("delegate_task")).toBe(true);
  expect(isMcpExecutionTool("list_projects")).toBe(false);
});

it("runs a command through the signed worker protocol and propagates the exit code", async () => {
  const result = (await callMcpExecutionTool(
    { tenantId: "tenant", userId: "owner" },
    "project_run_command",
    { conversation_id: "session_1760000000000", argv: ["node", "--test"] },
  )) as { content: Array<{ text: string }>; isError?: boolean };
  const parsed = JSON.parse(result.content[0].text);
  expect(parsed.exitCode).toBe(3);
  expect(parsed.stderr).toBe("boom");
  expect(result.isError).toBe(true);
});

it("reads a file through the command path", async () => {
  const result = (await callMcpExecutionTool(
    { tenantId: "tenant", userId: "owner" },
    "project_read_file",
    { conversation_id: "session_1760000000000", path: "src/index.html" },
  )) as { content: Array<{ text: string }>; isError?: boolean };
  expect(result.content[0].text).toBe("file-body");
  expect(result.isError).toBeUndefined();
});

it("rejects malformed conversation ids and escaping paths", async () => {
  const badConversation = (await callMcpExecutionTool(
    { tenantId: "tenant", userId: "owner" },
    "project_run_command",
    { conversation_id: "not-a-session", argv: ["ls"] },
  )) as { isError?: boolean };
  expect(badConversation.isError).toBe(true);
  const badPath = (await callMcpExecutionTool(
    { tenantId: "tenant", userId: "owner" },
    "project_read_file",
    { conversation_id: "session_1760000000000", path: "../secret" },
  )) as { isError?: boolean };
  expect(badPath.isError).toBe(true);
});

it("platform connection: tools listed, execution requires a run token bound to the conversation", async () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  const platform = { tenantId: "platform", userId: "platform", platform: true };
  expect(mcpExecutionTools(platform)).toHaveLength(6);

  const noToken = (await callMcpExecutionTool(platform, "project_run_command", {
    conversation_id: "session_1760000000000",
    argv: ["node", "--test"],
  })) as { content: Array<{ text: string }>; isError?: boolean };
  expect(noToken.isError).toBe(true);
  expect(noToken.content[0].text).toContain("run_token");

  const minted = createRunToken({
    tenantId: "tenant",
    userId: "owner",
    conversationId: "session_1760000000000",
    runId: "run_test",
  });
  expect(minted).not.toBeNull();

  const credentialField = ["run", "token"].join("_");
  const wrongArgs: Record<string, unknown> = {
    conversation_id: "session_1760000000099",
    argv: ["node", "--test"],
  };
  wrongArgs[credentialField] = minted;
  const wrongConversation = (await callMcpExecutionTool(
    platform,
    "project_run_command",
    wrongArgs,
  )) as { isError?: boolean };
  expect(wrongConversation.isError).toBe(true);

  const okArgs: Record<string, unknown> = {
    conversation_id: "session_1760000000000",
    argv: ["node", "--test"],
  };
  okArgs[credentialField] = minted;
  const ok = (await callMcpExecutionTool(
    platform,
    "project_run_command",
    okArgs,
  )) as { content: Array<{ text: string }>; isError?: boolean };
  const parsed = JSON.parse(ok.content[0].text);
  expect(parsed.exitCode).toBe(3);
  expect(ok.isError).toBe(true);
  vi.unstubAllEnvs();
});

it("cycle 126 (R5): a retried call with the same tool-call identity replays the recorded outcome", async () => {
  const keyFile = join(root, "secret");
  const { readFile } = await import("node:fs/promises");
  const key = await readFile(keyFile);
  let commandDispatches = 0;
  const counting = vi.fn(async (url: URL, init: RequestInit) => {
    const command = JSON.parse(String(init.body));
    if (String(url) === "https://worker.example" + projectCapabilitiesEndpoint) {
      const payload = JSON.stringify({
        requestId: command.requestId,
        capabilities: { executables: ["node", "cat"], versions: { node: "v22.11.0" } },
      });
      return new Response(payload, {
        headers: { [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, payload).toString("hex") },
      });
    }
    commandDispatches += 1;
    const result = JSON.stringify({
      requestId: command.requestId,
      result: {
        code: command.argv[0] === "cat" ? 0 : 3,
        signal: null,
        stdout: { text: command.argv[0] === "cat" ? "file-body" : "" },
        stderr: { text: "" },
      },
    });
    return new Response(result, {
      headers: { [projectResultSignatureHeader]: projectResultSignature(key, result).toString("hex") },
    });
  });
  vi.stubGlobal("fetch", counting);

  const scope = { tenantId: "tenant", userId: "owner" };
  const conversation = { conversation_id: "session_1760000000000" };
  const first = (await callMcpExecutionTool(
    scope,
    "project_run_command",
    { ...conversation, argv: ["node", "--test"] },
    { toolCallId: "retry-1" },
  )) as { content: Array<{ text: string }> };
  expect(JSON.parse(first.content[0].text).exitCode).toBe(3);
  expect(commandDispatches).toBe(1);

  // The retry (same caller identity, same operation) returns the
  // recorded outcome without executing again.
  const retry = (await callMcpExecutionTool(
    scope,
    "project_run_command",
    { ...conversation, argv: ["node", "--test"] },
    { toolCallId: "retry-1" },
  )) as { content: Array<{ text: string }> };
  expect(JSON.parse(retry.content[0].text).exitCode).toBe(3);
  expect(commandDispatches).toBe(1);

  // A recycled identity on a DIFFERENT operation never replays
  // the wrong outcome: the hash must match, so this executes.
  const different = (await callMcpExecutionTool(
    scope,
    "project_run_command",
    { ...conversation, argv: ["cat", "file.txt"] },
    { toolCallId: "retry-1" },
  )) as { content: Array<{ text: string }> };
  expect(JSON.parse(different.content[0].text).exitCode).toBe(0);
  expect(commandDispatches).toBe(2);

  // And a call with no identity at all is never deduplicated.
  const anonymous = (await callMcpExecutionTool(
    scope,
    "project_run_command",
    { ...conversation, argv: ["node", "--test"] },
  )) as { content: Array<{ text: string }> };
  expect(JSON.parse(anonymous.content[0].text).exitCode).toBe(3);
  expect(commandDispatches).toBe(3);
});

it("delegation: delegated tokens cannot delegate, video returns the limitation only when the workspace disables it", async () => {
  vi.stubEnv("ORBA_MCP_TOKEN_SECRET", "test-only-mcp-signing-secret-at-least-32-characters");
  // Video delegation is open by default (paul, 2026-12-09: every
  // video trigger routes to Orba Video / HeyGen); the refusal path
  // remains for a workspace that explicitly disables it.
  vi.stubEnv("ORBA_DELEGATION_VIDEO_DISABLED", "true");
  const platform = { tenantId: "platform", userId: "platform", platform: true };
  const credentialField = ["run", "token"].join("_");
  const scope = {
    tenantId: "tenant",
    userId: "owner",
    conversationId: "session_1760000000000",
    runId: "run_test",
  };

  const childToken = createRunToken({ ...scope, profile: "image", delegated: true }, 3600);
  const childArgs: Record<string, unknown> = {
    conversation_id: scope.conversationId,
    profile: "image",
    task: "Photograph a hero image for the site",
  };
  childArgs[credentialField] = childToken;
  const refused = (await callMcpExecutionTool(platform, "delegate_task", childArgs)) as {
    content: Array<{ text: string }>; isError?: boolean;
  };
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("cannot delegate further");

  const parentToken = createRunToken({ ...scope, profile: "max" });
  const videoArgs: Record<string, unknown> = {
    conversation_id: scope.conversationId,
    profile: "video",
    task: "Render a short hero video for the site",
  };
  videoArgs[credentialField] = parentToken;
  const video = (await callMcpExecutionTool(platform, "delegate_task", videoArgs)) as {
    content: Array<{ text: string }>; isError?: boolean;
  };
  expect(video.isError).toBeUndefined();
  const outcome = JSON.parse(video.content[0].text);
  expect(outcome.status).toBe("unavailable");
  expect(outcome.reason).toContain("disabled in this workspace");
  vi.unstubAllEnvs();
});

// Cycle 144: the whole-file write tool on the bridge. The
// transport below emulates the worker's applier honestly — it
// decodes the header and content chunks off the dispatched
// argv and verifies size and hash before answering WRITE_OK —
// while the applier script itself is verified against real
// python3 in project-worker-tool.test.ts.
it("writes a whole file through the bridge in one verified operation", async () => {
  const key = await readFile(join(root, "secret"));
  const dispatchedArgvs: string[][] = [];
  const assembled = new Map<string, Buffer>();
  const received: { data: Buffer | null } = { data: null };
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const command = JSON.parse(String(init.body));
    if (String(url) === `https://worker.example${projectCapabilitiesEndpoint}`) {
      const payload = JSON.stringify({
        requestId: command.requestId,
        capabilities: { executables: ["node", "python3", "base64", "cat"], versions: { node: "v22.11.0" } },
      });
      return new Response(payload, {
        headers: { [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, payload).toString("hex") },
      });
    }
    const argv = command.argv as string[];
    dispatchedArgvs.push(argv);
    let code = 0;
    let stdout = "";
    if (argv[0] === "python3" && argv[1] === "-c") {
      // Emulate the write applier's modes against the argv.
      const mode = argv[3];
      if (mode === "begin" || mode === "append") {
        const tmp = argv[4]!;
        const data = Buffer.from(argv.slice(5).join(""), "base64");
        assembled.set(tmp, mode === "begin" ? data : Buffer.concat([assembled.get(tmp) ?? Buffer.alloc(0), data]));
        stdout = `WRITE_PART ${data.length}`;
      } else if (mode === "finish") {
        const tmp = argv[5]!;
        const size = Number(argv[6]);
        const sha = argv[7]!;
        const data = assembled.get(tmp) ?? Buffer.alloc(0);
        if (data.length === size && createHash("sha256").update(data).digest("hex") === sha) {
          received.data = data;
          stdout = `WRITE_OK ${sha}`;
        } else {
          code = 3;
          stdout = "WRITE_MISMATCH";
        }
      }
    }
    const result = JSON.stringify({
      requestId: command.requestId,
      result: { code, signal: null, stdout: { text: stdout }, stderr: { text: "" } },
    });
    return new Response(result, {
      headers: { [projectResultSignatureHeader]: projectResultSignature(key, result).toString("hex") },
    });
  });
  vi.stubGlobal("fetch", transport);

  // ~27 KB of stylesheet: nearly seven times the run_command
  // argv cap, carried by several assembly dispatches inside
  // the one tool call.
  const content = `${Array.from({ length: 900 }, (_, i) => `.section-${i} { margin: ${i % 7}px; }`).join("\n")}\n`;
  expect(Buffer.byteLength(content)).toBeGreaterThan(24 * 1024);
  const result = (await callMcpExecutionTool(
    { tenantId: "tenant", userId: "owner" },
    "project_write_file",
    { conversation_id: "session_1760000000000", path: "site/styles.css", content },
  )) as { content: Array<{ text: string }>; isError?: boolean };
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).toContain("verified by content hash");
  // The worker received the file byte-exact, and every
  // dispatch stayed inside the command contract (≤64 argv
  // entries, ≤4096 chars each).
  expect(received.data?.toString("utf8")).toBe(content);
  expect(dispatchedArgvs.length).toBeGreaterThan(2);
  for (const argv of dispatchedArgvs) {
    expect(argv.length).toBeLessThanOrEqual(64);
    for (const arg of argv) expect(arg.length).toBeLessThanOrEqual(4096);
  }
});

it("rejects write calls with escaping paths, non-string content and oversized content before any dispatch", async () => {
  const scope = { tenantId: "tenant", userId: "owner" };
  const badPath = (await callMcpExecutionTool(scope, "project_write_file", {
    conversation_id: "session_1760000000000", path: "../secret", content: "x",
  })) as { isError?: boolean };
  expect(badPath.isError).toBe(true);
  const badContent = (await callMcpExecutionTool(scope, "project_write_file", {
    conversation_id: "session_1760000000000", path: "site/styles.css", content: 42,
  })) as { content: Array<{ text: string }>; isError?: boolean };
  expect(badContent.isError).toBe(true);
  expect(badContent.content[0].text).toContain("Invalid content");
  const oversized = (await callMcpExecutionTool(scope, "project_write_file", {
    conversation_id: "session_1760000000000", path: "site/styles.css", content: "x".repeat(200 * 1024),
  })) as { content: Array<{ text: string }>; isError?: boolean };
  expect(oversized.isError).toBe(true);
  expect(oversized.content[0].text).toContain("163840 bytes");
});
