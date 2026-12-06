import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLangdockVideo } from "./langdock-video";
import {
  answerVideoProgressQuestion,
  isVideoProgressQuestion,
} from "./langdock-video-followup";
import type { AskVideoStatusAgent } from "./langdock-video-status";

const mp4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41", "latin1"),
  Buffer.from([0, 0, 0, 0x10]),
  Buffer.from("free", "latin1"),
  Buffer.alloc(8, 0x11),
]);
const probeFacts = {
  formatNames: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
  width: 1080,
  height: 1920,
  duration: 30,
  hasAudio: true,
};
const owner = { tenantId: "tenant-a", userId: "alice" };
const conversationId = "conv-followup";

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-followup-"));
  const projectDb = join(directory, "projects.sqlite");
  SqliteProjectStore.createIsolated(projectDb, { scope: owner, authorize: () => true }).close();
  vi.stubEnv("ORBA_UPLOAD_DIR", join(directory, "uploads"));
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", projectDb);
  vi.stubEnv(
    "ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID",
    "26870b8b-b90f-4ee8-8f07-de84205d899c",
  );
  const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
  return { directory, store };
}

function videoJob(
  store: MediaJobStore,
  toolCallId: string,
  scope: { tenantId: string; userId: string } = owner,
  conversation: string = conversationId,
) {
  return prepareLangdockVideo(store, {
    ...scope,
    traceId: `trace-${toolCallId}`,
    toolCallId,
    conversationId: conversation,
    arguments: { prompt: "Vertical video" },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("isVideoProgressQuestion", () => {
  it("recognizes natural progress questions", () => {
    for (const text of [
      "Where is my video?",
      "Is the video done yet?",
      "What's the status of my video?",
      "How is the render coming along?",
      "Is it done?",
      "Did you make the video yet?",
      "¿Ya está listo el video?",
      "¿Cómo va el progreso del video?",
    ])
      expect(isVideoProgressQuestion(text), text).toBe(true);
  });

  it("does not swallow creation requests or general chat", () => {
    for (const text of [
      "Generate a 30-second vertical video about Orba",
      "Create a video of a cat riding a bicycle",
      "Make a video for my bakery, 15 seconds, no music",
      "Tell me about video marketing",
      "What is a video codec?",
      "Hello, how are you today?",
    ])
      expect(isVideoProgressQuestion(text), text).toBe(false);
  });
});

describe("answerVideoProgressQuestion", () => {
  it("reports a running job with its persisted progress", async () => {
    const { directory, store } = setup();
    try {
      const job = videoJob(store, "fu-running");
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-fu-1");
      store.recordProgress(job.jobId, 45);
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({
          video_id: "video-fu-1",
          status: "processing",
          video_url: null,
          progress: 45,
        }),
      }));
      const answer = await answerVideoProgressQuestion(store, owner, conversationId, { ask });
      expect(answer).toContain("still rendering");
      expect(answer).toContain("45%");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reconciles first and answers with the playable artifact link once completed", async () => {
    const { directory, store } = setup();
    try {
      const job = videoJob(store, "fu-completing");
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-fu-2");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({
          video_id: "video-fu-2",
          status: "completed",
          video_url: "https://cdn.example.test/renders/video-fu-2.mp4?sig=fixture",
        }),
      }));
      const answer = await answerVideoProgressQuestion(store, owner, conversationId, {
        ask,
        ingestDeps: { download: async () => mp4, probe: async () => probeFacts },
      });
      expect(answer).toContain(
        "[View Generated Video](/api/artifacts/tenant-a/langdock-video/video-fu-2.mp4)",
      );
      expect(store.get(job.jobId)).toMatchObject({ status: "completed" });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("answers a completed job straight from the journal, with no provider read", async () => {
    const { directory, store } = setup();
    try {
      const job = videoJob(store, "fu-done");
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-fu-3");
      store.complete(job.jobId, {
        artifact: {
          url: "/api/artifacts/tenant-a/langdock-video/video-fu-3.mp4",
          mediaType: "video/mp4",
          bytes: mp4.length,
          sha256: "a".repeat(64),
        },
        verified: true,
        retained: true,
        finalized: true,
      });
      const ask = vi.fn<AskVideoStatusAgent>(async () => {
        throw new Error("must not be called for a terminal job");
      });
      const answer = await answerVideoProgressQuestion(store, owner, conversationId, { ask });
      expect(answer).toContain("/api/artifacts/tenant-a/langdock-video/video-fu-3.mp4");
      expect(ask).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports a failed job with its provider error", async () => {
    const { directory, store } = setup();
    try {
      const job = videoJob(store, "fu-failed");
      store.fail(job.jobId, { code: "PROVIDER_VIDEO_FAILED", message: "The render failed." });
      const answer = await answerVideoProgressQuestion(store, owner, conversationId, {});
      expect(answer).toContain("PROVIDER_VIDEO_FAILED");
      expect(answer).toContain("The render failed.");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns undefined when the conversation owns no Langdock job", async () => {
    const { directory, store } = setup();
    try {
      expect(await answerVideoProgressQuestion(store, owner, conversationId, {})).toBeUndefined();
      // A GPU-worker job in the same conversation is not a Langdock video job.
      store.create({
        ...owner,
        traceId: "trace-gpu",
        toolCallId: "gpu-call",
        toolName: "media_video_generate",
        conversationId,
        arguments: { prompt: "gpu video" },
      });
      expect(await answerVideoProgressQuestion(store, owner, conversationId, {})).toBeUndefined();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("never answers for another tenant or another conversation", async () => {
    const { directory, store } = setup();
    try {
      videoJob(store, "fu-owned");
      const otherTenant = { tenantId: "tenant-b", userId: "bob" };
      expect(
        await answerVideoProgressQuestion(store, otherTenant, conversationId, {}),
      ).toBeUndefined();
      expect(
        await answerVideoProgressQuestion(store, owner, "conv-someone-else", {}),
      ).toBeUndefined();
      // Same tenant, different user: still not the owner.
      expect(
        await answerVideoProgressQuestion(
          store,
          { tenantId: "tenant-a", userId: "mallory" },
          conversationId,
          {},
        ),
      ).toBeUndefined();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
