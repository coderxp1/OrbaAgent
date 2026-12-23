import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * Cycle 151 (battery attempt 23 build 5): the execution bridge
 * prose named only four of the six tools the bridge serves —
 * project_write_file and delegate_task were missing from the
 * agent's stated toolset while EXECUTION_TOOLS served them.
 * The prose now names every served tool (seven since
 * connector_read joined the set). The Langdock transport is
 * mocked; the bridge block is captured from the exact history
 * the run sends, and the named set is checked against the
 * served set itself (mcpExecutionTools on the platform scope),
 * so the two cannot drift apart silently again.
 */
const captured = vi.hoisted(() => ({
  calls: [] as Array<{ messages: Array<{ role: string; text: string }> }>,
}));

vi.mock("@orbaagent/agent-runtime", () => ({
  LANGDOCK_AGENT_API_ENDPOINT: "https://langdock.example",
  createLangdockAgentApiClient: () => ({
    runText: async (call: { messages: Array<{ role: string; text: string }> }) => {
      captured.calls.push(call);
      return { text: "Done.", toolCalls: [], toolResults: [], finishReason: "stop" };
    },
  }),
  createStreamingHttpsPost: () => () => {
    throw new Error("not used in this test");
  },
  readLangdockApiKeyFile: () => "test-api-key",
}));

import { runLangdockPrimaryChat } from "./langdock-primary.js";
import { mcpExecutionTools } from "./mcp-execution.js";

let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.ORBA_MCP_TOKEN_SECRET;
  process.env.ORBA_MCP_TOKEN_SECRET = "cycle-151-bridge-prose-test-secret-0123456789";
  captured.calls.length = 0;
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.ORBA_MCP_TOKEN_SECRET;
  else process.env.ORBA_MCP_TOKEN_SECRET = savedSecret;
});

it("the execution bridge prose names every tool the bridge serves", async () => {
  await runLangdockPrimaryChat({
    profile: "max",
    history: [{ role: "user", text: "Build the vineyard site." }],
    identity: { tenantId: "tenant", userId: "owner" },
    conversationId: "session_1700000000000",
    runId: "run-bridge-prose",
  });
  const lastMessage = captured.calls.at(-1)?.messages.at(-1)?.text ?? "";
  expect(lastMessage).toContain("You have Orba project tools attached (");
  const served = mcpExecutionTools({ tenantId: "tenant", userId: "owner", platform: true }).map(
    (tool) => (tool as { name: string }).name,
  );
  expect(served).toHaveLength(7);
  for (const name of served) expect(lastMessage).toContain(name);
  expect(lastMessage).toContain(
    "(project_run_command, project_patch_file, project_write_file, delegate_task, project_list_files, project_read_file, connector_read)",
  );
});
