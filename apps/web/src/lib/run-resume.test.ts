import { describe, expect, it } from "vitest";
import { historyFromStoredMessages, profileForInterruptedRun } from "./run-resume";
import type { ChatRunRecord } from "./chat-runs";

function record(partial: Partial<ChatRunRecord>): ChatRunRecord {
  return {
    runId: "run_x",
    traceId: "trace-x",
    conversationId: "session_1796828825006",
    tenantId: "tenant-1",
    userId: "user-1",
    status: "interrupted",
    text: "",
    createdAt: 1,
    updatedAt: 1,
    finishedAt: 2,
    resumeCount: 0,
    ...partial,
  };
}

describe("historyFromStoredMessages", () => {
  it("keeps only string user/assistant messages, trimmed and bounded", () => {
    const history = historyFromStoredMessages([
      { role: "user", content: "  make a video  " },
      { role: "assistant", content: "Production is running." },
      { role: "system", content: "ignore me" },
      { role: "user", content: { parts: [] } },
      { role: "assistant", content: "   " },
      null,
      "junk",
    ]);
    expect(history).toEqual([
      { role: "user", text: "make a video" },
      { role: "assistant", text: "Production is running." },
    ]);
  });
});

describe("profileForInterruptedRun", () => {
  it("prefers the interrupted run's own traced profile", () => {
    const run = record({ trace: { profile: "video", tools: [] } });
    const other = record({ runId: "run_old", trace: { profile: "max", tools: [] } });
    expect(profileForInterruptedRun([other, run], run)).toBe("video");
  });

  it("falls back to the newest traced profile in the conversation (pre-103 runs)", () => {
    const run = record({});
    const older = record({ runId: "run_1", trace: { profile: "light", tools: [] } });
    const newer = record({ runId: "run_2", trace: { profile: "video", tools: [] } });
    expect(profileForInterruptedRun([older, newer, run], run)).toBe("video");
  });

  it("returns null when nothing in the conversation was ever traced", () => {
    const run = record({});
    expect(profileForInterruptedRun([run], run)).toBeNull();
  });
});
