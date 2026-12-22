import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callMcpExecutionTool } from "./mcp-execution.js";

/**
 * Cycle 151 (battery attempt 23 build 5): the bridge catch-all
 * used to answer a failed call with "The execution outcome is
 * unavailable." — the same "unavailable" wording the worker
 * tools' transport catches used, and the wording the agent
 * generalised into "the workspace tools are gone". The catch-all
 * now classifies the event as a single failed call whose outcome
 * could not be confirmed and states that the tools remain
 * attached. The worker-tool factories are mocked to throw, which
 * is the unexpected-failure shape the catch-all exists for.
 */
vi.mock("./project-worker-tool.js", () => ({
  WRITE_FILE_MAX_BYTES: 160 * 1024,
  projectWorkerTool: () => {
    throw new Error("worker transport exploded");
  },
  projectPatchTool: () => {
    throw new Error("worker transport exploded");
  },
  projectWriteTool: () => {
    throw new Error("worker transport exploded");
  },
}));

const ENV_KEYS = [
  "ORBA_PROJECT_WORKER_ENABLED",
  "ORBA_PROJECT_WORKER_ORIGIN",
  "ORBA_PROJECT_WORKER_KEY_FILE",
  "ORBA_PROJECT_WORKER_STATE_DB",
  "ORBA_PROJECT_WORKER_TENANT",
  "ORBA_PROJECT_WORKER_USER",
] as const;

let root: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = await mkdtemp(join(tmpdir(), "orba-mcp-catchall-"));
  const keyFile = join(root, "secret");
  await writeFile(keyFile, randomBytes(32));
  process.env.ORBA_PROJECT_WORKER_ENABLED = "true";
  process.env.ORBA_PROJECT_WORKER_ORIGIN = "https://worker.example";
  process.env.ORBA_PROJECT_WORKER_KEY_FILE = keyFile;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(root, "state.db");
  process.env.ORBA_PROJECT_WORKER_TENANT = "tenant";
  process.env.ORBA_PROJECT_WORKER_USER = "owner";
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

it("an unexpected bridge failure is classified as one unconfirmed call, tools still attached", async () => {
  const result = (await callMcpExecutionTool(
    { tenantId: "tenant", userId: "owner" },
    "project_run_command",
    { conversation_id: "session_1700000000000", argv: ["node", "--version"] },
  )) as { isError?: boolean; content?: Array<{ text?: string }> };
  expect(result.isError).toBe(true);
  const text = result.content?.[0]?.text ?? "";
  expect(text).toContain("This single tool call failed");
  expect(text).toContain("outcome could not be confirmed");
  expect(text).toContain("remain attached and available");
  expect(text).not.toContain("outcome is unavailable");
});
