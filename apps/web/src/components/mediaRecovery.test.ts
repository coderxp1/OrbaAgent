import type { ChatMessage } from "@orbaagent/shared";
import { describe, expect, it } from "vitest";
import {
  RECOVERY_BACKOFF_AFTER_MS,
  RECOVERY_INITIAL_INTERVAL_MS,
  RECOVERY_MAX_INTERVAL_MS,
  RECOVERY_MAX_TOTAL_MS,
  RECOVERY_NO_JOB_GRACE_MS,
  type RecoveredMediaJob,
  applyRecoveredJobs,
  fetchMediaJobHistory,
  foldHistoryJobs,
  nextPollDelay,
  pendingRecovery,
  recoveryOutcome,
  runMediaRecovery,
} from "./mediaRecovery";

const job = (overrides: Partial<RecoveredMediaJob> = {}): RecoveredMediaJob => ({
  jobId: "mj_1",
  traceId: "trace_server",
  requestId: "trace_client",
  toolCallId: "call_1",
  toolName: "media_video_generate",
  kind: "video",
  status: "running",
  terminal: false,
  recoveryState: "client_disconnected",
  prompt: "a cat",
  artifact: null,
  error: null,
  toolCall: { id: "call_1", name: "media_video_generate", arguments: { prompt: "a cat" } },
  toolResult: null,
  ...overrides,
});
const completed = job({
  status: "completed",
  terminal: true,
  artifact: {
    url: "/api/artifacts/a/vid_1/c.mp4",
    sha256: "x",
    verified: true,
    retained: true,
    finalized: true,
  },
  toolResult: {
    toolCallId: "call_1",
    name: "media_video_generate",
    success: true,
    output: JSON.stringify({ artifactUrl: "/api/artifacts/a/vid_1/c.mp4" }),
    metadata: { artifactUrl: "/api/artifacts/a/vid_1/c.mp4" },
  },
});

/** Fake clock + fetch sequence. Each entry is a status code or a job list. */
function harness(sequence: Array<number | RecoveredMediaJob[]>) {
  let now = 0;
  const delays: number[] = [];
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const next = sequence.length > 1 ? sequence.shift()! : sequence[0];
    if (typeof next === "number") return new Response(null, { status: next });
    return Response.json({ jobs: next });
  }) as typeof fetch;
  const sleep = async (ms: number) => {
    delays.push(ms);
    now += ms;
  };
  return { fetchImpl, sleep, delays, calls, now: () => now };
}

describe("media recovery polling", () => {
  it("polls every 5 s, backs off to 10 s after a minute and stops once the job is terminal", async () => {
    expect(nextPollDelay(0)).toBe(RECOVERY_INITIAL_INTERVAL_MS);
    expect(nextPollDelay(RECOVERY_BACKOFF_AFTER_MS)).toBe(RECOVERY_MAX_INTERVAL_MS);
    const seq: Array<number | RecoveredMediaJob[]> = [404, 404];
    for (let i = 0; i < 13; i++) seq.push([job()]);
    seq.push([completed]);
    const h = harness(seq);
    const seen: string[] = [];
    const result = await runMediaRecovery({
      ids: { requestId: "trace_client", traceId: "trace_server" },
      fetchImpl: h.fetchImpl,
      sleep: h.sleep,
      now: h.now,
      onJobs: (jobs) => seen.push(jobs[0].status),
    });
    expect(result.outcome).toBe("recovered");
    expect(result.attempts).toBe(16);
    expect(h.calls[0]).toBe("/api/media/jobs?traceId=trace_server&requestId=trace_client");
    expect(h.delays.slice(0, 12).every((d) => d === 5000)).toBe(true);
    expect(h.delays.slice(12).every((d) => d === 10000)).toBe(true);
    expect(seen.at(-1)).toBe("completed");
  });

  it("gives up when the server never registers a job, and when the total budget elapses", async () => {
    const none = harness([404]);
    const noJob = await runMediaRecovery({
      ids: { requestId: "r" },
      fetchImpl: none.fetchImpl,
      sleep: none.sleep,
      now: none.now,
    });
    expect(noJob.outcome).toBe("exhausted");
    expect(none.now()).toBeGreaterThanOrEqual(RECOVERY_NO_JOB_GRACE_MS);
    expect(none.now()).toBeLessThan(RECOVERY_NO_JOB_GRACE_MS + RECOVERY_INITIAL_INTERVAL_MS);

    const forever = harness([[job()]]);
    const stuck = await runMediaRecovery({
      ids: { traceId: "t" },
      fetchImpl: forever.fetchImpl,
      sleep: forever.sleep,
      now: forever.now,
    });
    expect(stuck.outcome).toBe("exhausted");
    expect(forever.now()).toBeGreaterThanOrEqual(RECOVERY_MAX_TOTAL_MS);
    expect(forever.now()).toBeLessThan(RECOVERY_MAX_TOTAL_MS + RECOVERY_MAX_INTERVAL_MS);
  });

  it("treats transient errors as retryable and an expired session as fatal", async () => {
    const flaky = harness([500, [completed]]);
    expect(
      (
        await runMediaRecovery({
          ids: { traceId: "t" },
          fetchImpl: flaky.fetchImpl,
          sleep: flaky.sleep,
          now: flaky.now,
        })
      ).outcome,
    ).toBe("recovered");
    const expired = harness([401]);
    const result = await runMediaRecovery({
      ids: { traceId: "t" },
      fetchImpl: expired.fetchImpl,
      sleep: expired.sleep,
      now: expired.now,
    });
    expect(result).toMatchObject({ outcome: "exhausted", attempts: 1 });
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    const h = harness([[job()]]);
    const sleep = async (ms: number) => {
      await h.sleep(ms);
      controller.abort();
    };
    const result = await runMediaRecovery({
      ids: { traceId: "t" },
      signal: controller.signal,
      fetchImpl: h.fetchImpl,
      sleep,
      now: h.now,
    });
    expect(result.outcome).toBe("aborted");
  });

  it("classifies outcomes", () => {
    expect(recoveryOutcome([])).toBe("pending");
    expect(recoveryOutcome([job()])).toBe("pending");
    expect(recoveryOutcome([completed])).toBe("recovered");
    expect(
      recoveryOutcome([
        job({ status: "failed", terminal: true, error: { code: "X", message: "boom" } }),
      ]),
    ).toBe("failed");
  });
});

describe("folding recovered jobs into the conversation", () => {
  const assistant: ChatMessage = {
    id: "msg_ast_1",
    role: "assistant",
    content: "Working on it.",
    toolCalls: [{ id: "call_1", name: "media_video_generate", arguments: { prompt: "a cat" } }],
    toolResults: [
      {
        toolCallId: "call_1",
        name: "media_video_generate",
        success: false,
        output: "",
        error: "connection closed",
      },
    ],
  };

  it("replaces the provisional failure with the real result without duplicating tool calls", () => {
    const first = applyRecoveredJobs(assistant, [job()], {
      requestId: "trace_client",
      status: "recovering",
      startedAt: "2026-01-01T00:00:00Z",
    });
    expect(first.toolCalls).toHaveLength(1);
    expect(first.toolResults).toHaveLength(1);
    expect(first.content).toBe("Working on it.");
    expect(first.mediaRecovery).toMatchObject({
      requestId: "trace_client",
      status: "recovering",
      traceId: "trace_server",
    });
    const done = applyRecoveredJobs(first, [completed], { status: "recovered", attempts: 3 });
    expect(done.toolCalls).toHaveLength(1);
    expect(done.toolResults).toHaveLength(1);
    expect(done.toolResults?.[0].success).toBe(true);
    expect(JSON.parse(done.toolResults?.[0].output ?? "{}").artifactUrl).toBe(
      "/api/artifacts/a/vid_1/c.mp4",
    );
    expect(done.mediaRecovery?.status).toBe("recovered");
    // Applying the same terminal job again is a no-op.
    expect(applyRecoveredJobs(done, [completed]).toolResults).toHaveLength(1);
  });

  it("adds the tool call when the client never saw tool_call_start", () => {
    const bare: ChatMessage = { id: "m", role: "assistant", content: "" };
    const out = applyRecoveredJobs(bare, [job()]);
    expect(out.toolCalls).toEqual([completed.toolCall]);
    expect(out.toolResults).toEqual([]);
  });

  it("resumes only a recent, still-recovering turn after a refresh", () => {
    const recent = new Date().toISOString();
    const messages: ChatMessage[] = [
      { role: "user", content: "make a video" },
      {
        id: "m1",
        role: "assistant",
        content: "",
        mediaRecovery: {
          requestId: "r1",
          traceId: "t1",
          status: "recovering",
          startedAt: recent,
          attempts: 2,
        },
      },
    ];
    expect(pendingRecovery(messages)).toMatchObject({ ids: { requestId: "r1", traceId: "t1" } });
    const stale = new Date(Date.now() - 2 * 3_600_000).toISOString();
    expect(
      pendingRecovery([
        {
          id: "m2",
          role: "assistant",
          content: "",
          mediaRecovery: { requestId: "r2", status: "recovering", startedAt: stale, attempts: 0 },
        },
      ]),
    ).toBeNull();
    expect(
      pendingRecovery([
        {
          id: "m3",
          role: "assistant",
          content: "",
          mediaRecovery: { requestId: "r3", status: "recovered", startedAt: recent, attempts: 1 },
        },
      ]),
    ).toBeNull();
    expect(pendingRecovery([{ role: "assistant", content: "plain" }])).toBeNull();
  });
});

describe("conversation media job history", () => {
  it("fetches history by conversation id and maps 404 to null", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({ jobs: [completed] });
    }) as typeof fetch;
    await expect(fetchMediaJobHistory("conv-1", fetchImpl)).resolves.toEqual([completed]);
    expect(calls).toEqual(["/api/media/jobs?conversationId=conv-1"]);
    const notFound = (async () => new Response("nope", { status: 404 })) as typeof fetch;
    await expect(fetchMediaJobHistory("conv-1", notFound)).resolves.toBeNull();
    await expect(fetchMediaJobHistory("", fetchImpl)).resolves.toBeNull();
  });

  it("folds a completed history job into its original turn, beyond the resume window", () => {
    const stale = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const messages: ChatMessage[] = [
      { role: "user", content: "make a video" },
      {
        id: "m1",
        role: "assistant",
        content: "",
        mediaRecovery: {
          requestId: "trace_client",
          traceId: "trace_server",
          status: "recovering",
          startedAt: stale,
          attempts: 9,
        },
      },
    ];
    // Too old to resume polling, but history still delivers the outcome.
    expect(pendingRecovery(messages)).toBeNull();
    const folded = foldHistoryJobs(messages, [completed]);
    expect(folded).not.toBe(messages);
    expect(folded[1].toolCalls).toEqual([completed.toolCall]);
    expect(folded[1].toolResults).toEqual([completed.toolResult]);
  });

  it("renders the real acceptance video in its original conversation with no manual step", () => {
    // The 2026-12-06 acceptance job, with its exact production identifiers
    // (HeyGen video ce53495d31f84c58bed03823e1c3df31, 8,824,287-byte
    // artifact). During acceptance it was recovered manually; the history
    // fold is what delivers it automatically on conversation load.
    const artifactUrl = "/api/artifacts/a/langdock-video/ce53495d31f84c58bed03823e1c3df31.mp4";
    const acceptance = job({
      jobId: "mj_74d684b4-3a07-47bb-8498-532f852a76f7",
      traceId: "orba-video-studio-acceptance-render",
      requestId: "req-acceptance",
      toolCallId: "orba-video-studio-acceptance-render",
      status: "completed",
      terminal: true,
      artifact: {
        url: artifactUrl,
        sha256: "e".repeat(64),
        verified: true,
        retained: true,
        finalized: true,
      },
      toolCall: {
        id: "orba-video-studio-acceptance-render",
        name: "media_video_generate",
        arguments: { prompt: "approved acceptance prompt" },
      },
      toolResult: {
        toolCallId: "orba-video-studio-acceptance-render",
        name: "media_video_generate",
        success: true,
        output: JSON.stringify({ artifactUrl }),
        metadata: { artifactUrl },
      },
    });
    const stale = new Date(Date.now() - 5 * 3_600_000).toISOString();
    const messages: ChatMessage[] = [
      { role: "user", content: "approved acceptance prompt" },
      {
        id: "m-acceptance",
        role: "assistant",
        content: "",
        mediaRecovery: {
          requestId: "req-acceptance",
          traceId: "orba-video-studio-acceptance-render",
          status: "recovering",
          startedAt: stale,
          attempts: 12,
        },
      },
    ];
    expect(pendingRecovery(messages)).toBeNull();
    const folded = foldHistoryJobs(messages, [acceptance]);
    expect(folded).not.toBe(messages);
    expect(folded[1].toolCalls).toEqual([acceptance.toolCall]);
    expect(folded[1].toolResults).toEqual([acceptance.toolResult]);
    expect(folded[1].toolResults?.[0].metadata?.artifactUrl).toBe(artifactUrl);
  });

  it("leaves messages untouched when no turn owns the job", () => {
    const messages: ChatMessage[] = [{ role: "assistant", content: "plain" }];
    expect(foldHistoryJobs(messages, [completed])).toBe(messages);
  });
});
