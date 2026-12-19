import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLangdockVideo } from "@/lib/media-jobs/langdock-video";
import { getMediaJobStore, resetMediaJobStores } from "@/lib/media-jobs/store";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as jobsGet } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const alice = { tenantId: "a", userId: "alice" };
const conversationId = "conv-history";
const artifactUrl = "/api/artifacts/a/langdock-video/video-hist-1.mp4";

let root: string;
let jobsFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "media-jobs-history-"));
  jobsFile = join(root, "media-jobs.sqlite");
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("caller-a")]: { tenantId: "a", userId: "alice" },
      [hash("caller-b")]: { tenantId: "b", userId: "bob" },
      [hash("caller-c")]: { tenantId: "a", userId: "charlie" },
    }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_MEDIA_JOBS_DB_FILE", jobsFile);
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const jobs = (query: string, key = "caller-a") =>
  jobsGet(
    new Request(`https://orbaagent.dev/api/media/jobs?${query}`, {
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    }),
  );

/** A Langdock job that completed three hours ago — far beyond the client resume window. */
function oldCompletedJob() {
  const store = MediaJobStore.open(jobsFile, { serverInstance: "history-test" });
  const job = prepareLangdockVideo(store, {
    ...alice,
    traceId: "trace_history_1",
    requestId: "req_history_1",
    toolCallId: "hist-call-1",
    conversationId,
    arguments: { prompt: "Vertical video" },
  });
  store.recordLangdockVideoReceipt(alice, job.jobId, "video-hist-1");
  store.complete(job.jobId, {
    artifact: { url: artifactUrl, mediaType: "video/mp4", bytes: 4321, sha256: "d".repeat(64) },
    verified: true,
    retained: true,
    finalized: true,
  });
  store.close();
  const raw = new DatabaseSync(jobsFile);
  const threeHoursAgo = Date.now() - 3 * 60 * 60_000;
  raw
    .prepare("UPDATE media_jobs SET created_at=?, completed_at=? WHERE job_id=?")
    .run(threeHoursAgo, threeHoursAgo + 60_000, job.jobId);
  raw.close();
  resetMediaJobStores();
  return job;
}

/**
 * The real acceptance job from the 2026-12-06 staging run, seeded with its
 * exact production identifiers. It was recovered MANUALLY through this
 * endpoint during acceptance; the behaviour under test here is that the
 * history read returns it for its original conversation so the client can
 * render it in place with no manual step (the client half is covered by
 * the mediaRecovery fold test using the same identifiers).
 */
const acceptanceJob = {
  jobId: "mj_74d684b4-3a07-47bb-8498-532f852a76f7",
  videoId: "ce53495d31f84c58bed03823e1c3df31",
  artifactBytes: 8_824_287,
  conversationId: "conv-acceptance",
  artifactUrl: "/api/artifacts/a/langdock-video/ce53495d31f84c58bed03823e1c3df31.mp4",
};

function seedAcceptanceJob() {
  const store = MediaJobStore.open(jobsFile, { serverInstance: "history-test" });
  store.close();
  const raw = new DatabaseSync(jobsFile);
  const created = Date.now() - 5 * 60 * 60_000;
  raw
    .prepare(
      `INSERT INTO media_jobs (job_id, trace_id, request_id, tool_call_id, tenant_id, user_id,
         conversation_id, tool_name, kind, provider, arguments_json, status, server_instance,
         worker_job_id, artifact_url, artifact_sha256, artifact_bytes, artifact_media_type,
         verified, retained, finalized, created_at, updated_at, completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      acceptanceJob.jobId,
      "orba-video-studio-acceptance-render",
      "req-acceptance",
      "orba-video-studio-acceptance-render",
      "a",
      "alice",
      acceptanceJob.conversationId,
      "media_video_generate",
      "video",
      "langdock-heygen",
      JSON.stringify({ prompt: "approved acceptance prompt" }),
      "completed",
      "history-test",
      acceptanceJob.videoId,
      acceptanceJob.artifactUrl,
      "e".repeat(64),
      acceptanceJob.artifactBytes,
      "video/mp4",
      1,
      1,
      1,
      created,
      created + 120_000,
      created + 120_000,
    );
  raw.close();
  resetMediaJobStores();
}

describe("GET /api/media/jobs conversation history", () => {
  it("returns the real acceptance job for its original conversation", async () => {
    seedAcceptanceJob();
    const response = await jobs(`conversationId=${acceptanceJob.conversationId}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0]).toMatchObject({
      jobId: acceptanceJob.jobId,
      status: "completed",
      terminal: true,
      provider: "langdock-heygen",
      workerJobId: acceptanceJob.videoId,
      artifact: {
        url: acceptanceJob.artifactUrl,
        bytes: acceptanceJob.artifactBytes,
        verified: true,
        retained: true,
      },
    });
    // And it stays invisible to everyone else.
    expect((await jobs(`conversationId=${acceptanceJob.conversationId}`, "caller-b")).status).toBe(404);
    expect((await jobs(`conversationId=${acceptanceJob.conversationId}`, "caller-c")).status).toBe(404);
  });

  it("returns a completed job long after the recovery resume window", async () => {
    const job = oldCompletedJob();
    const response = await jobs(`conversationId=${conversationId}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0]).toMatchObject({
      jobId: job.jobId,
      status: "completed",
      terminal: true,
      provider: "langdock-heygen",
      artifact: { url: artifactUrl, verified: true, retained: true },
    });
  });

  it("includes still-running jobs in the history listing", async () => {
    const store = getMediaJobStore()!;
    const job = prepareLangdockVideo(store, {
      ...alice,
      traceId: "trace_history_2",
      toolCallId: "hist-call-2",
      conversationId,
      arguments: { prompt: "Vertical video" },
    });
    store.recordLangdockVideoReceipt(alice, job.jobId, "video-hist-2");
    const response = await jobs(`conversationId=${conversationId}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.jobs[0]).toMatchObject({ jobId: job.jobId, status: "running", terminal: false });
  });

  it("hides the history from other tenants and other users", async () => {
    oldCompletedJob();
    expect((await jobs(`conversationId=${conversationId}`, "caller-b")).status).toBe(404);
    expect((await jobs(`conversationId=${conversationId}`, "caller-c")).status).toBe(404);
    expect((await jobs("conversationId=conv-nobody")).status).toBe(404);
  });

  it("still requires a selector", async () => {
    expect((await jobs("")).status).toBe(400);
  });
});
