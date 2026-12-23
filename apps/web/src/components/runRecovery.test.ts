import { describe, expect, it, vi } from "vitest";
import { messageFromRun, pollRunUntilDone, type ChatRunSummary } from "./runRecovery";

const completedRun: ChatRunSummary = {
  runId: "run_1",
  traceId: "trace_1",
  status: "completed",
  text: "Working on it now.Done. The file is created and verified.",
  createdAt: 1_000,
  finishedAt: 61_000,
  trace: {
    profile: "max",
    model: "claude-opus-5-5@default",
    tools: [
      { name: "mcp_orba_execution_engine_project_run_command", success: true },
      { name: "mcp_orba_execution_engine_project_read_file", success: false },
    ],
  },
  result: {
    durationMs: 59_000,
    narration: "Working on it now.",
    agentLabel: "Orba Max · Elite Execution Agent",
  },
};

describe("messageFromRun", () => {
  it("splits narration from the answer and restores duration, attribution and activity", () => {
    const message = messageFromRun(completedRun, "msg_1");
    expect(message.content).toBe("Done. The file is created and verified.");
    expect(message.runSummary).toEqual({ durationMs: 59_000, narration: "Working on it now." });
    expect(message.agentLabel).toBe("Orba Max · Elite Execution Agent");
    expect(message.toolCalls).toHaveLength(2);
    expect(message.toolResults?.[1].success).toBe(false);
  });

  it("falls back to the journal window for duration when no result was recorded", () => {
    const message = messageFromRun({ ...completedRun, result: undefined }, "msg_2");
    expect(message.runSummary?.durationMs).toBe(60_000);
    expect(message.content).toBe(completedRun.text);
  });
});

describe("pollRunUntilDone", () => {
  it("returns the terminal run and reports progress while it runs", async () => {
    const running: ChatRunSummary = { ...completedRun, status: "running", text: "partial", finishedAt: null, result: undefined };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ runs: [running] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ runs: [completedRun] }), { status: 200 }));
    const onProgress = vi.fn();
    const run = await pollRunUntilDone({
      conversationId: "session_1",
      traceId: "trace_1",
      signal: new AbortController().signal,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onProgress,
      intervalMs: 1,
    });
    expect(run?.status).toBe("completed");
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("returns null when the journal never contains the run", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ runs: [] }), { status: 200 }));
    const run = await pollRunUntilDone({
      conversationId: "session_1",
      traceId: "trace_missing",
      signal: new AbortController().signal,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      intervalMs: 1,
    });
    expect(run).toBeNull();
  });
});
