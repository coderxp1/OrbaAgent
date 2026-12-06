import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLangdockVideo, reconcileLangdockVideo } from "@/lib/media-jobs/langdock-video";
import { getMediaJobStore, resetMediaJobStores } from "@/lib/media-jobs/store";
import type { MediaJob, MediaJobStore } from "@/lib/media-jobs/store";
import type { MediaJobScope } from "@orbaagent/agent-runtime/durable-media-jobs";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as jobsGet } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

// The route builds its provider readers through this module; substitute the
// wiring point so the test scripts the readers while the real durable
// reconciliation (langdock-video.ts) still runs.
const wiring = vi.hoisted(() => ({
  calls: [] as string[],
  handler: null as
    | null
    | ((
        store: MediaJobStore,
        scope: MediaJobScope,
        job: MediaJob,
      ) => Promise<MediaJob | undefined>),
}));
vi.mock("@/lib/media-jobs/langdock-video-status", () => ({
  reconcileLangdockVideoJob: (store: MediaJobStore, scope: MediaJobScope, job: MediaJob) => {
    wiring.calls.push(job.jobId);
    if (!wiring.handler) throw new Error("no scripted reader wiring");
    return wiring.handler(store, scope, job);
  },
}));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const scopeA = { tenantId: "a", userId: "alice" };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "media-jobs-langdock-route-"));
  wiring.calls = [];
  wiring.handler = null;
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [hash("caller-a")]: { tenantId: "a", userId: "alice" } }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_TENANT_ID", "a");
  vi.stubEnv("ORBA_TENANTS", "a,b");
  const dbFile = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(dbFile, { scope: scopeA, authorize: () => true }).close();
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", dbFile);
  vi.stubEnv("ORBA_MEDIA_JOBS_DB_FILE", join(root, "media-jobs.sqlite"));
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const jobs = (query: string) =>
  jobsGet(
    new Request(`https://orbaagent.dev/api/media/jobs?${query}`, {
      headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
    }),
  );

function langdockJob(traceId: string, toolCallId: string) {
  const store = getMediaJobStore()!;
  const job = prepareLangdockVideo(store, {
    ...scopeA,
    traceId,
    toolCallId,
    arguments: { prompt: "Vertical video" },
  });
  store.recordLangdockVideoSession(scopeA, job.jobId, "session-1");
  store.recordLangdockVideoReceipt(scopeA, job.jobId, "video-1");
  return job;
}

describe("GET /api/media/jobs Langdock reconciliation", () => {
  it("completes a running Langdock job through the status readers", async () => {
    const job = langdockJob("trace_langdock_1", "ld-call-1");
    const delivery = {
      artifact: {
        url: "/api/artifacts/a/langdock-video/video-1.mp4",
        mediaType: "video/mp4",
        bytes: 100,
        sha256: "b".repeat(64),
      },
      verified: true,
      retained: true,
      finalized: true,
    };
    wiring.handler = (store, scope, found) =>
      reconcileLangdockVideo(store, scope, found.jobId, async (videoId) => ({
        jobId: videoId,
        state: "completed",
        delivery,
      }));
    const response = await jobs("traceId=trace_langdock_1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(wiring.calls).toEqual([job.jobId]);
    expect(body.jobs[0]).toMatchObject({
      status: "completed",
      terminal: true,
      provider: "langdock-heygen",
      workerJobId: "video-1",
      artifact: { url: delivery.artifact.url, verified: true, retained: true, finalized: true },
    });
  });

  it("exposes provider progress from the status read in the poll response", async () => {
    const job = langdockJob("trace_langdock_progress", "ld-call-progress");
    wiring.handler = (store, scope, found) =>
      reconcileLangdockVideo(store, scope, found.jobId, async (videoId) => ({
        jobId: videoId,
        state: "running",
        progress: 62,
      }));
    const response = await jobs("traceId=trace_langdock_progress");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs[0]).toMatchObject({ status: "running", progress: 62 });
    expect(getMediaJobStore()!.get(job.jobId)).toMatchObject({ progress: 62 });
  });

  it("serializes progress as null — never a synthesized number — when the provider reports none", async () => {
    const job = langdockJob("trace_langdock_noprogress", "ld-call-noprogress");
    wiring.handler = (store, scope, found) =>
      reconcileLangdockVideo(store, scope, found.jobId, async (videoId) => ({
        jobId: videoId,
        state: "running",
        // No progress field at all: the API must not invent one.
      }));
    const response = await jobs("traceId=trace_langdock_noprogress");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs[0].status).toBe("running");
    expect(body.jobs[0].progress).toBeNull();
    expect(getMediaJobStore()!.get(job.jobId)!.progress ?? null).toBeNull();
  });

  it("answers 200 with the job still running when the status read fails", async () => {
    const job = langdockJob("trace_langdock_2", "ld-call-2");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    wiring.handler = async () => {
      throw Object.assign(new Error("Quota exhausted"), { code: "heygen_quota_exceeded" });
    };
    const response = await jobs("traceId=trace_langdock_2");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs[0]).toMatchObject({ status: "running", terminal: false });
    expect(warn.mock.calls.flat().join(" ")).toContain("heygen_quota_exceeded");
    expect(getMediaJobStore()!.get(job.jobId)).toMatchObject({ status: "running" });
  });

  it("does not route GPU-worker jobs through the Langdock readers", async () => {
    const store = getMediaJobStore()!;
    const job = store.create({
      ...scopeA,
      traceId: "trace_gpu_1",
      toolCallId: "gpu-call",
      toolName: "media_video_generate",
      arguments: { prompt: "a cat riding a bicycle" },
    });
    expect(job.provider).toBe("orba-media-worker");
    wiring.handler = async () => {
      throw new Error("must not be called for GPU jobs");
    };
    const response = await jobs("traceId=trace_gpu_1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(wiring.calls).toEqual([]);
    expect(body.jobs[0]).toMatchObject({ status: "running", provider: "orba-media-worker" });
  });
});
