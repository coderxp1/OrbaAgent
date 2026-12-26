import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@orbaagent/agent-runtime";
import { createMuseRunGateway } from "@orbaagent/model-gateway";
import { ChatCompletionRequestSchema, type NormalizedEvent } from "@orbaagent/shared";
import { expect, it, vi } from "vitest";
import { AgentOrchestrator } from "./orchestrator.js";

const scope = {
  tenantId: "tenant-fixture",
  userId: "user-fixture",
  conversationId: "chat-fixture",
  agentRunId: "run-fixture",
};
const request = ChatCompletionRequestSchema.parse({
  messages: [{ role: "user", content: "List files in this directory." }],
  trace: { ...scope, traceId: "trace-fixture" },
});
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const options = {
  scope,
  modelId: "fixture-only",
  entitled: () => true,
  signal: new AbortController().signal,
};
it("uses the native registry and returns the isolated workspace listing to the offline Muse adapter", async () => {
  const workspacePath = await mkdtemp(join(tmpdir(), "orba-muse-"));
  try {
    await writeFile(join(workspacePath, "proof.html"), "fixture");
    let turns = 0;
    let continuation = "";
    const gateway = createMuseRunGateway({
      ...options,
      transport: async function* (input) {
        turns++;
        if (turns === 1) {
          yield {
            kind: "call",
            call: { id: "list-1", name: "list_files", arguments: { dirPath: "." } },
          };
          yield { kind: "end", usage, reason: "tool_calls" };
        } else {
          continuation = String(input.messages.find((m) => m.toolCallId === "list-1")?.content);
          yield { kind: "text", delta: "The directory contains proof.html." };
          yield { kind: "end", usage, reason: "stop" };
        }
      },
    });
    const registry = new ToolRegistry({ allowedToolNames: ["list_files"] });
    registry.activateTools(["list_files"]);
    const agent = new AgentOrchestrator({
      gateway,
      registry,
      workspacePath,
      readOnly: true,
      scopedToolNames: ["list_files"],
      maxIterations: 3,
    });
    const events: NormalizedEvent[] = [];
    for await (const event of agent.executeAgentLoop(request)) events.push(event);
    expect(events.find((e) => e.toolResult?.name === "list_files")?.toolResult).toMatchObject({
      success: true,
      output: expect.stringContaining("proof.html"),
    });
    expect(continuation).toContain("proof.html");
    expect(turns).toBe(2);
    expect(gateway.auditLogs.map((a) => a.provider)).toEqual(["muse", "muse"]);
  } finally {
    await rm(workspacePath, { recursive: true, force: true });
  }
});
it.each(["tenantId", "userId", "conversationId", "agentRunId"])(
  "refuses a different %s before transport",
  async (key) => {
    const transport = vi.fn(async function* () {
      yield { kind: "end", usage, reason: "stop" };
    });
    const gateway = createMuseRunGateway({ ...options, transport });
    const result = await gateway
      .streamChat({ ...request, trace: { ...request.trace, [key]: "other" } })
      .next();
    expect(result.value).toMatchObject({ type: "error" });
    expect(transport).not.toHaveBeenCalled();
  },
);
it("denies missing entitlement and cancellation", () => {
  const transport = vi.fn(async function* () {
    yield { kind: "end", usage, reason: "stop" };
  });
  expect(() => createMuseRunGateway({ ...options, transport, entitled: () => false })).toThrow(
    "denied",
  );
  expect(() =>
    createMuseRunGateway({ ...options, transport, signal: AbortSignal.abort() }),
  ).toThrow();
  expect(transport).not.toHaveBeenCalled();
});

it("guards direct adapter calls and rechecks access before each turn", async () => {
  let allowed = true;
  const transport = vi.fn(async function* () {
    yield { kind: "end", usage, reason: "stop" };
  });
  const gateway = createMuseRunGateway({ ...options, entitled: () => allowed, transport });
  const { adapter } = gateway.getAdapterForModel(options.modelId);
  await expect(
    adapter.chat({
      ...request,
      modelId: options.modelId,
      trace: { ...request.trace, userId: "other" },
    }),
  ).rejects.toThrow("scope mismatch");
  allowed = false;
  expect((await gateway.streamChat(request).next()).value).toMatchObject({ type: "error" });
  expect(transport).not.toHaveBeenCalled();
});

it("forwards the backend abort signal and withholds interrupted tool calls", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const gateway = createMuseRunGateway({
    ...options,
    signal: controller.signal,
    transport: async function* (_, signal) {
      received = signal;
      yield { kind: "call", call: { id: "cancelled", name: "list_files", arguments: {} } };
      controller.abort();
      yield { kind: "end", usage, reason: "tool_calls" };
    },
  });
  const events: NormalizedEvent[] = [];
  for await (const e of gateway.streamChat({
    ...request,
    tools: [{ name: "list_files", description: "List", parameters: { type: "object" } }],
  }))
    events.push(e);
  expect(received).toBe(controller.signal);
  expect(events.some((e) => e.toolCall)).toBe(false);
  expect(events.some((e) => e.type === "error")).toBe(true);
});
