import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type HeyGenStatusTransport, createHeyGenStatusClient } from "./heygen-status-client";
import { prepareLangdockVideo } from "./langdock-video";
import { LangdockVideoStatusError, reconcileLangdockVideoJob } from "./langdock-video-status";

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

const probeFacts = {
  formatNames: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
  width: 1080,
  height: 1920,
  duration: 30,
  hasAudio: true,
};

/**
 * A HeyGen MCP transport stub behind the real status client: the readers run
 * against the production allowlist and reply parsing, only the wire is fake.
 * The server advertises creation tools too — the readers must never call them.
 */
function heygenReturning(payload: Record<string, unknown> | string) {
  const transport: HeyGenStatusTransport = {
    listTools: vi.fn(async () => [
      { name: "get_video_agent_session" },
      { name: "get_video" },
      { name: "create_video_agent" },
      { name: "upload_asset" },
    ]),
    callTool: vi.fn(async () => ({
      isError: false,
      content: [
        {
          type: "text",
          text: typeof payload === "string" ? payload : JSON.stringify(payload),
        },
      ],
    })),
    disconnect: vi.fn(async () => {}),
  };
  return { transport, heygen: createHeyGenStatusClient(async () => transport) };
}

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-status-"));
  const uploads = join(directory, "uploads");
  const projectDb = join(directory, "projects.sqlite");
  SqliteProjectStore.createIsolated(projectDb, { scope: owner, authorize: () => true }).close();
  vi.stubEnv("ORBA_UPLOAD_DIR", uploads);
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", projectDb);
  const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
  return { directory, uploads, store };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
      const { transport, heygen } = heygenReturning({
        session_id: "session-1",
        status: "completed",
        video_id: "video-1",
      });
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
      });
      expect(reconciled).toMatchObject({
        status: "running",
        providerSessionId: "session-1",
        workerJobId: "video-1",
      });
      // Exactly one provider call, and it is the read-only session tool —
      // never a creation tool, even though the server advertises them.
      expect(transport.callTool).toHaveBeenCalledTimes(1);
      expect(transport.callTool).toHaveBeenCalledWith("get_video_agent_session", {
        session_id: "session-1",
      });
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
      const { heygen } = heygenReturning({
        session_id: "session-2",
        status: "failed",
        video_id: null,
      });
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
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
      const { transport, heygen } = heygenReturning({
        video_id: "video-1",
        status: "completed",
        video_url: "https://cdn.example.test/renders/video-1.mp4?sig=fixture",
      });
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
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
      expect(transport.callTool).toHaveBeenCalledTimes(1);
      expect(transport.callTool).toHaveBeenCalledWith("get_video", { video_id: "video-1" });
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
      const { heygen } = heygenReturning({
        video_id: "video-9",
        status: "failed",
        video_url: null,
      });
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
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
      const { heygen } = heygenReturning({
        error_code: "heygen_quota_exceeded",
        error_message: "Quota exhausted",
      });
      const error = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LangdockVideoStatusError);
      expect(error).toMatchObject({ code: "heygen_quota_exceeded", message: "Quota exhausted" });
      expect(store.get(job.jobId)).toMatchObject({ status: "running", workerJobId: "video-7" });
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves the job running when the provider reply cannot be verified", async () => {
    const { directory, store } = setup();
    try {
      const job = prepareLangdockVideo(store, {
        ...owner,
        traceId: "video-pilot",
        toolCallId: "unverified-call",
        arguments: { prompt: "Vertical video" },
      });
      store.recordLangdockVideoSession(owner, job.jobId, "session-4");
      const { heygen } = heygenReturning("The session is still rendering, check back later.");
      const error = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "HEYGEN_STATUS_UNVERIFIED" });
      expect(store.get(job.jobId)).toMatchObject({ status: "running", workerJobId: null });
    } finally {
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
      const { transport, heygen } = heygenReturning({
        video_id: "video-5",
        status: "processing",
        video_url: null,
      });
      const deps = { heygen };
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(transport.callTool).toHaveBeenCalledTimes(1);
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(transport.callTool).toHaveBeenCalledTimes(1);
      now += 29_999;
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(transport.callTool).toHaveBeenCalledTimes(1);
      now += 1;
      await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, deps);
      expect(transport.callTool).toHaveBeenCalledTimes(2);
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
      const { transport, heygen } = heygenReturning({
        video_id: "video-6",
        status: "processing",
        video_url: null,
      });
      const reconciled = await reconcileLangdockVideoJob(store, owner, store.get(job.jobId)!, {
        heygen,
      });
      expect(reconciled).toMatchObject({ status: "running", workerJobId: "video-6" });
      expect(transport.callTool).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
