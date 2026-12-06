import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLangdockVideo } from "./langdock-video";
import {
  type AskVideoStatusAgent,
  LangdockVideoStatusError,
  langdockVideoStatusAgentId,
  langdockVideoStatusAgentPinnedId,
  langdockVideoSubmissionAgentId,
  reconcileLangdockVideoJob,
} from "./langdock-video-status";

// Minimal ISO-BMFF container: ftyp(isom) + free box. Enough for the content
// sniffer and the Projects journal's magic-byte check; the ffprobe facts are
// injected, so no real streams are needed here.
const mp4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41", "latin1"),
  Buffer.from([0, 0, 0, 0x10]),
  Buffer.from("free", "latin1"),
  Buffer.alloc(8, 0x11),
]);
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const owner = { tenantId: "tenant-a", userId: "owner" };

/** The dedicated read-only status agent the readers must address. */
const statusAgentId = langdockVideoStatusAgentPinnedId;

const probeFacts = {
  formatNames: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
  width: 1080,
  height: 1920,
  duration: 30,
  hasAudio: true,
};

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-status-"));
  const uploads = join(directory, "uploads");
  const projectDb = join(directory, "projects.sqlite");
  SqliteProjectStore.createIsolated(projectDb, { scope: owner, authorize: () => true }).close();
  vi.stubEnv("ORBA_UPLOAD_DIR", uploads);
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", projectDb);
  vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", statusAgentId);
  const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
  return { directory, uploads, store };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Langdock video status agent configuration", () => {
  it("resolves the status agent ID from the environment", () => {
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", statusAgentId);
    expect(langdockVideoStatusAgentId()).toBe(statusAgentId);
  });

  it("fails closed when the status agent ID is unset", () => {
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", "");
    const error = (() => {
      try {
        langdockVideoStatusAgentId();
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(LangdockVideoStatusError);
    expect(error).toMatchObject({ code: "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED" });
  });

  it("fails closed when the status agent ID names any agent other than the pinned one", () => {
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", "some-other-read-only-agent");
    const error = (() => {
      try {
        langdockVideoStatusAgentId();
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(LangdockVideoStatusError);
    expect(error).toMatchObject({ code: "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED" });
  });

  it("fails closed when the status agent ID names the submission agent", () => {
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", langdockVideoSubmissionAgentId);
    const error = (() => {
      try {
        langdockVideoStatusAgentId();
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(LangdockVideoStatusError);
    expect(error).toMatchObject({ code: "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED" });
  });

  it("never reads status when the status agent is not configured", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "unconfigured-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoSession(owner, job.jobId, "session-8");
      vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", "");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({ session_id: "session-8", state: "pending", video_id: null }),
      }));
      const error = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LangdockVideoStatusError);
      expect(error).toMatchObject({ code: "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED" });
      // The failure happens before any MCP round trip, and the job stays open.
      expect(ask).not.toHaveBeenCalled();
      expect(store.get(job.jobId)).toMatchObject({ status: "running", workerJobId: null });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("never reads status through the submission agent when it is configured as the status agent", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "submission-agent-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-8");
      vi.stubEnv("ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID", langdockVideoSubmissionAgentId);
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({ video_id: "video-8", status: "processing", video_url: null }),
      }));
      const error = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LangdockVideoStatusError);
      expect(error).toMatchObject({ code: "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED" });
      expect(ask).not.toHaveBeenCalled();
      expect(store.get(job.jobId)).toMatchObject({ status: "running", workerJobId: "video-8" });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("Langdock video status readers", () => {
  it("progresses a session-only job to video-assigned with one read-only session lookup", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "session-call",
        arguments: { prompt: "Vertical video" },
      });
      expect(store.recordLangdockVideoSession(owner, job.jobId, "session-1")).toBe(true);
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({
          session_id: "session-1",
          state: "video_assigned",
          video_id: "video-1",
        }),
      }));
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      });
      expect(reconciled).toMatchObject({
        status: "running",
        providerSessionId: "session-1",
        workerJobId: "video-1",
      });
      expect(ask).toHaveBeenCalledTimes(1);
      const [agentId, prompt] = ask.mock.calls[0];
      // The lookup goes to the env-configured read-only status agent — never
      // to the Video Studio submission agent.
      expect(agentId).toBe(statusAgentId);
      expect(agentId).not.toBe(langdockVideoSubmissionAgentId);
      expect(prompt).toContain(
        'HeyGen "Get video agent session" action for session ID "session-1"',
      );
      expect(prompt).toContain("Do not create, submit, retry or upload anything");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails the job when the session reports failed", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "session-failed-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoSession(owner, job.jobId, "session-2");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({ session_id: "session-2", state: "failed", video_id: null }),
      }));
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      });
      expect(reconciled).toMatchObject({
        status: "failed",
        errorCode: "PROVIDER_VIDEO_SESSION_STOPPED",
      });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("completes the job with a verified, retained artifact when Get video reports completed", async () => {
    const { directory, uploads, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "completed-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoSession(owner, job.jobId, "session-3");
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-1");
      const download = vi.fn(async () => mp4);
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({
          video_id: "video-1",
          status: "completed",
          video_url: "https://cdn.example.test/renders/video-1.mp4?sig=fixture",
        }),
      }));
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
        ingestDeps: { download, probe: async () => probeFacts },
      });
      const url = "/api/artifacts/tenant-a/langdock-video/video-1.mp4";
      expect(reconciled).toMatchObject({
        status: "completed",
        workerJobId: "video-1",
        verified: true,
        retained: true,
        finalized: true,
        artifact: { url, mediaType: "video/mp4", bytes: mp4.length, sha256: hash(mp4) },
      });
      expect(reconciled?.provenance.projectId).toBeTruthy();
      expect(ask).toHaveBeenCalledTimes(1);
      const [agentId, prompt] = ask.mock.calls[0];
      expect(agentId).toBe(statusAgentId);
      expect(prompt).toContain('HeyGen "Get video" action for video ID "video-1"');
      expect(download).toHaveBeenCalledExactlyOnceWith(
        "https://cdn.example.test/renders/video-1.mp4?sig=fixture",
      );
      const stored = join(uploads, "tenant-a", "langdock-video", "video-1.mp4");
      expect(existsSync(stored)).toBe(true);
      expect(readFileSync(stored)).toEqual(mp4);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails the job when Get video reports failed, without downloading anything", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "video-failed-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-9");
      const download = vi.fn(async () => mp4);
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({ video_id: "video-9", status: "failed", video_url: null }),
      }));
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
        ingestDeps: { download, probe: async () => probeFacts },
      });
      expect(reconciled).toMatchObject({ status: "failed", errorCode: "PROVIDER_VIDEO_FAILED" });
      expect(download).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("surfaces the provider error code and leaves the job running when the reply is a provider failure", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "provider-error-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-7");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({
          error_code: "heygen_quota_exceeded",
          error_message: "Quota exhausted",
        }),
      }));
      const error = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LangdockVideoStatusError);
      expect(error).toMatchObject({ code: "heygen_quota_exceeded", message: "Quota exhausted" });
      expect(store.get(job.jobId)).toMatchObject({ status: "running", workerJobId: "video-7" });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves the job running when the agent reply cannot be verified", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "unverified-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoSession(owner, job.jobId, "session-4");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: "The session is still rendering, check back later.",
      }));
      const error = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "LANGDOCK_VIDEO_STATUS_UNVERIFIED" });
      expect(store.get(job.jobId)).toMatchObject({ status: "running", workerJobId: null });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists provider progress reported by the session read", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "session-progress-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoSession(owner, job.jobId, "session-5");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({
          session_id: "session-5",
          state: "pending",
          video_id: null,
          progress: 45,
        }),
      }));
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      });
      expect(reconciled).toMatchObject({ status: "running", progress: 45 });
      expect(ask.mock.calls[0][1]).toContain('"progress"');
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists provider progress reported by the video read and tolerates its absence", async () => {
    const { directory, store } = setup();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "video-progress-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-11");
      let reply: Record<string, unknown> = {
        video_id: "video-11",
        status: "processing",
        video_url: null,
      };
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify(reply),
      }));
      const deps = { ask };
      // No progress in the reply: the job simply has none (backward compatible).
      const first = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(first).toMatchObject({ status: "running", progress: null });
      now += 30_000;
      reply = { video_id: "video-11", status: "processing", video_url: null, progress: "62" };
      const second = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(second).toMatchObject({ status: "running", progress: 62 });
      // An out-of-range value is clamped, never stored raw.
      now += 30_000;
      reply = { video_id: "video-11", status: "processing", video_url: null, progress: 140 };
      const third = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(third).toMatchObject({ status: "running", progress: 100 });
    } finally {
      clock.mockRestore();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("enforces the 30s minimum poll interval between status reads", async () => {
    const { directory, store } = setup();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "interval-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-5");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({ video_id: "video-5", status: "processing", video_url: null }),
      }));
      const deps = { ask };
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(ask).toHaveBeenCalledTimes(1);
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(ask).toHaveBeenCalledTimes(1);
      now += 29_999;
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(ask).toHaveBeenCalledTimes(1);
      now += 1;
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(ask).toHaveBeenCalledTimes(2);
      expect(store.get(job.jobId)).toMatchObject({ status: "running" });
    } finally {
      clock.mockRestore();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not read status while another recovery claim holds the lease", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "lease-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoReceipt(owner, job.jobId, "video-6");
      // Another process holds a fresh recovery claim on this job.
      expect(store.claimRecovery(job.jobId, 10 * 60_000)).toBe(true);
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: JSON.stringify({ video_id: "video-6", status: "processing", video_url: null }),
      }));
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        ask,
      });
      expect(reconciled).toMatchObject({ status: "running", workerJobId: "video-6" });
      expect(ask).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
