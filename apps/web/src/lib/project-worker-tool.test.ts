import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectCommandSignature, projectResultSignature, projectResultSignatureHeader } from "@orbaagent/shared/project-worker-protocol";
import { expect, it, vi } from "vitest";
import { projectWorkerTool } from "./project-worker-tool.js";

it("signs a command from the scoped Chat tool and preserves failed exit status", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-chat-worker-"));
  const key = randomBytes(32);
  const keyFile = join(root, "secret");
  await writeFile(keyFile, key);
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const body = String(init.body);
    const command = JSON.parse(body);
    expect(String(url)).toBe("https://worker.example/v1/project-command");
    expect(init.headers).toMatchObject({
      authorization: "OrbaWorker " + projectCommandSignature(key, body).toString("hex"),
    });
    expect(command).toMatchObject({ tenantId: "tenant", taskId: expect.stringMatching(/^[a-f0-9]{64}$/), argv: ["node", "--test"] });
    const result = JSON.stringify({
      requestId: command.requestId,
      result: { code: 7, signal: null, stdout: { text: "" }, stderr: { text: "failed test" } },
    });
    return new Response(result, { headers: {
      [projectResultSignatureHeader]: projectResultSignature(key, result).toString("hex"),
    } });
  });
  vi.stubGlobal("fetch", transport);
  try {
    const identity = { authenticated: true, tenantId: "tenant", userId: "owner" };
    const env = {
      ORBA_PROJECT_WORKER_ENABLED: "true",
      ORBA_PROJECT_WORKER_ORIGIN: "https://worker.example",
      ORBA_PROJECT_WORKER_KEY_FILE: keyFile,
      ORBA_PROJECT_WORKER_TENANT: "tenant",
      ORBA_PROJECT_WORKER_USER: "owner",
    };
    const signal = new AbortController().signal;
    expect(projectWorkerTool({ ...identity, userId: "other" }, "run", "session_1760000000000", signal, env)).toBeUndefined();
    const tool = projectWorkerTool(identity, "run", "session_1760000000000", signal, env)!;
    const context = { ...identity, agentRunId: "run", workspaceDir: "/unused" };
    const args = { argv: ["node", "--test"], _toolCallId: "call" };
    expect((await tool.execute(args, { ...context, agentRunId: "other" })).success).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    const result = await tool.execute(args, context);
    expect(result).toMatchObject({ success: false, toolCallId: "call" });
    expect(JSON.parse(result.output as string)).toMatchObject({ code: 7 });
    const followup = projectWorkerTool(identity, "followup", "session_1760000000000", signal, env)!;
    await followup.execute(args, { ...context, agentRunId: "followup" });
    const dispatches = transport.mock.calls.map(([, request]) => JSON.parse(String(request.body)));
    expect(dispatches).toHaveLength(2);
    expect(dispatches[0].taskId).toBe(dispatches[1].taskId);
    expect(dispatches[0].requestId).not.toBe(dispatches[1].requestId);
    expect(projectWorkerTool(identity, "run", "../../other", signal, env)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});
