import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLangdockVideo } from "./langdock-video";
import {
  type AskVideoStatusAgent,
  langdockVideoStatusAgentPinnedId,
} from "./langdock-video-status";
import {
  DEFAULT_LANGDOCK_RECONCILER_INTERVAL_MS,
  langdockReconcilerIntervalMs,
  reconcileOpenLangdockVideoJobs,
  startLangdockVideoReconciler,
  stopLangdockVideoReconciler,
} from "./langdock-video-reconciler";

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
const ownerA = { tenantId: "tenant-a", userId: "alice" };
const ownerB = { tenantId: "tenant-b", userId: "bob" };
const statusAgentId = langdockVideoStatusAgentPinnedId;

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-reconciler-"));
  const uploads = join(directory, "uploads");
  for (const scope of [ownerA, ownerB]) {
    SqliteProjectStore.createIsolated(join(directory, `projects-${scope.tenantId}.sqlite`), {
      scope,
      authorize: () => true,
    }).close();
  }
  vi.stubEnv("ORBA_UPLOAD_DIR", uploads);
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", statusAgentId);
  return { directory, uploads };
}

afterEach(() => {
  stopLangdockVideoReconciler();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const completedAsk = (videoId: string) =>
  vi.fn<AskVideoStatusAgent>(async () => ({
    isError: false,
    text: JSON.stringify({
      video_id: videoId,
      status: "completed",
      video_url: `https://cdn.example.test/renders/${videoId}.mp4?sig=fixture`,
    }),
  }));

describe("Langdock background reconciler", () => {
  it("parses the sweep interval with a sane default and clamps", () => {
    expect(langdockReconcilerIntervalMs(undefined)).toBe(
      DEFAULT_LANGDOCK_RECONCILER_INTERVAL_MS,
    );
    expect(langdockReconcilerIntervalMs("not-a-number")).toBe(
      DEFAULT_LANGDOCK_RECONCILER_INTERVAL_MS,
    );
    expect(langdockReconcilerIntervalMs("45000")).toBe(45_000);
    expect(langdockReconcilerIntervalMs("1")).toBe(5_000);
    expect(langdockReconcilerIntervalMs("99999999")).toBe(600_000);
  });

  it("completes a stale job from a previous server instance with no client poll", async () => {
    const { directory } = setup();
    const file = join(directory, "jobs.sqlite");
    try {
      vi.stubEnv("ORBA_PROJECT_DB_FILE", join(directory, "projects-tenant-a.sqlite"));
      const first = MediaJobStore.open(file, { serverInstance: "web-old" });
      const job = prepareLangdockVideo(first, {
        ...ownerA,
        traceId: "trace-stale",
        toolCallId: "stale-call",
        arguments: { prompt: "Vertical video" },
      });
      first.recordLangdockVideoReceipt(ownerA, job.jobId, "video-stale");
      first.close();

      // A new instance marks the orphaned job interrupted; the sweep finishes it.
      const restarted = MediaJobStore.open(file, { serverInstance: "web-new" });
      expect(restarted.get(job.jobId)?.status).toBe("interrupted");
      const ask = completedAsk("video-stale");
      const result = await reconcileOpenLangdockVideoJobs(restarted, {
        ask,
        ingestDeps: { download: async () => mp4, probe: async () => probeFacts },
      });
      expect(result).toMatchObject({ scanned: 1, completed: 1, errors: 0 });
      const after = restarted.get(job.jobId);
      expect(after).toMatchObject({
        status: "completed",
        verified: true,
        retained: true,
        artifact: {
          url: "/api/artifacts/tenant-a/langdock-video/video-stale.mp4",
          sha256: createHash("sha256").update(mp4).digest("hex"),
        },
      });
      restarted.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reconciles each tenant's jobs under their own scope and skips other providers", async () => {
    const { directory } = setup();
    const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
    try {
      vi.stubEnv("ORBA_PROJECT_DB_FILE", join(directory, "projects-tenant-b.sqlite"));
      const jobB = prepareLangdockVideo(store, {
        ...ownerB,
        traceId: "trace-b",
        toolCallId: "b-call",
        arguments: { prompt: "Bob video" },
      });
      store.recordLangdockVideoReceipt(ownerB, jobB.jobId, "video-b");
      const gpu = store.create({
        ...ownerA,
        traceId: "trace-gpu",
        toolCallId: "gpu-call",
        toolName: "media_video_generate",
        arguments: { prompt: "gpu video" },
      });
      const ask = completedAsk("video-b");
      const result = await reconcileOpenLangdockVideoJobs(store, {
        ask,
        ingestDeps: { download: async () => mp4, probe: async () => probeFacts },
      });
      // Only the Langdock job was scanned; it completed into tenant-b's artifacts.
      expect(result).toMatchObject({ scanned: 1, completed: 1, errors: 0 });
      expect(store.get(jobB.jobId)).toMatchObject({
        status: "completed",
        artifact: { url: "/api/artifacts/tenant-b/langdock-video/video-b.mp4" },
      });
      expect(store.get(gpu.jobId)).toMatchObject({ status: "running", provider: "orba-media-worker" });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask.mock.calls[0][0]).toBe(statusAgentId);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps sweeping past a job whose status read fails", async () => {
    const { directory } = setup();
    const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
    try {
      vi.stubEnv("ORBA_PROJECT_DB_FILE", join(directory, "projects-tenant-a.sqlite"));
      const failing = prepareLangdockVideo(store, {
        ...ownerA,
        traceId: "trace-fail",
        toolCallId: "fail-call",
        arguments: { prompt: "Failing video" },
      });
      store.recordLangdockVideoReceipt(ownerA, failing.jobId, "video-fail");
      const healthy = prepareLangdockVideo(store, {
        ...ownerA,
        traceId: "trace-ok",
        toolCallId: "ok-call",
        arguments: { prompt: "Healthy video" },
      });
      store.recordLangdockVideoReceipt(ownerA, healthy.jobId, "video-ok");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const ask = vi.fn<AskVideoStatusAgent>(async (_agentId, prompt) => {
        if (prompt.includes('"video-fail"'))
          return {
            isError: false,
            text: JSON.stringify({ error_code: "heygen_quota_exceeded", error_message: "Quota" }),
          };
        return {
          isError: false,
          text: JSON.stringify({
            video_id: "video-ok",
            status: "completed",
            video_url: "https://cdn.example.test/renders/video-ok.mp4?sig=fixture",
          }),
        };
      });
      const result = await reconcileOpenLangdockVideoJobs(store, {
        ask,
        ingestDeps: { download: async () => mp4, probe: async () => probeFacts },
      });
      expect(result).toMatchObject({ scanned: 2, completed: 1, errors: 1 });
      expect(store.get(failing.jobId)).toMatchObject({ status: "running" });
      expect(store.get(healthy.jobId)).toMatchObject({ status: "completed" });
      expect(warn.mock.calls.flat().join(" ")).toContain("heygen_quota_exceeded");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not start when the media job journal is not configured", () => {
    vi.stubEnv("ORBA_MEDIA_JOBS_DB_FILE", "");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", "");
    expect(startLangdockVideoReconciler()).toBe(false);
  });

  it("starts once and stops cleanly with an injected store", () => {
    const { directory } = setup();
    const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
    try {
      expect(startLangdockVideoReconciler({ store, intervalMs: 600_000 })).toBe(true);
      expect(startLangdockVideoReconciler({ store, intervalMs: 600_000 })).toBe(true);
      stopLangdockVideoReconciler();
      expect(startLangdockVideoReconciler({ store, intervalMs: 600_000 })).toBe(true);
    } finally {
      stopLangdockVideoReconciler();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
