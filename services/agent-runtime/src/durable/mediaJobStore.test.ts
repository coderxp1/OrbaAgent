import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEDIA_PROVIDER, MediaJobStore, sanitizeForJournal } from "./mediaJobStore.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "media-jobs-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const scope = { tenantId: "tenant-a", userId: "alice" };
const base = {
  ...scope,
  traceId: "trace_1",
  requestId: "req_1",
  toolCallId: "call_1",
  toolName: "media_video_generate",
  arguments: { prompt: "a cat on a bike", image_data: "AAAA", model: "some-model" },
};

describe("MediaJobStore", () => {
  it("creates a running job at tool-call start without journaling inline payloads", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"), { serverInstance: "web-1" });
    const job = store.create(base);
    expect(job.status).toBe("running");
    expect(job.kind).toBe("video");
    expect(job.prompt).toBe("a cat on a bike");
    expect(job.model).toBe("some-model");
    expect(job.arguments).toEqual({ prompt: "a cat on a bike", model: "some-model" });
    expect(job.recoveryState).toBe("client_connected");
    expect(job.serverInstance).toBe("web-1");
    store.close();
  });

  it("scopes lookups to tenant AND user", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"));
    store.create(base);
    expect(store.findForOwner(scope, { traceId: "trace_1" })).toHaveLength(1);
    expect(store.findForOwner(scope, { requestId: "req_1" })).toHaveLength(1);
    expect(
      store.findForOwner({ tenantId: "tenant-b", userId: "alice" }, { traceId: "trace_1" }),
    ).toEqual([]);
    expect(
      store.findForOwner({ tenantId: "tenant-a", userId: "charlie" }, { traceId: "trace_1" }),
    ).toEqual([]);
    expect(store.findForOwner(scope, {})).toEqual([]);
    store.close();
  });

  it("links a worker delivery to the oldest open job of that tenant and kind, preferring a prompt match", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"));
    const first = store.create({ ...base, toolCallId: "c1", arguments: { prompt: "red car" } });
    const second = store.create({ ...base, toolCallId: "c2", arguments: { prompt: "blue boat" } });
    const otherTenant = store.create({ ...base, tenantId: "tenant-b", toolCallId: "c3" });
    const image = store.create({ ...base, toolCallId: "c4", toolName: "media_image_generate" });

    const linked = store.linkDelivered({
      tenantId: "tenant-a",
      kind: "video",
      workerJobId: "vid_abc",
      artifact: {
        url: "/api/artifacts/tenant-a/vid_abc/a.mp4",
        sha256: "s1",
        bytes: 10,
        mediaType: "video/mp4",
      },
      promptHint: "cinematic blue boat on the sea",
    });
    expect(linked?.jobId).toBe(second.jobId);
    expect(linked?.status).toBe("delivered");
    expect(linked?.workerJobId).toBe("vid_abc");
    expect(linked?.rawArtifact?.url).toBe("/api/artifacts/tenant-a/vid_abc/a.mp4");

    // Re-delivery of the same worker job is idempotent.
    const again = store.linkDelivered({
      tenantId: "tenant-a",
      kind: "video",
      workerJobId: "vid_abc",
      artifact: { url: "/api/artifacts/tenant-a/vid_abc/a.mp4" },
    });
    expect(again?.jobId).toBe(second.jobId);

    // Without a hint the oldest open job wins; other tenant and other kind are never touched.
    const next = store.linkDelivered({
      tenantId: "tenant-a",
      kind: "video",
      workerJobId: "vid_def",
      artifact: { url: "/api/artifacts/tenant-a/vid_def/b.mp4" },
    });
    expect(next?.jobId).toBe(first.jobId);
    expect(store.get(otherTenant.jobId)?.status).toBe("running");
    expect(store.get(image.jobId)?.status).toBe("running");
    expect(
      store.linkDelivered({
        tenantId: "tenant-a",
        kind: "video",
        workerJobId: "vid_ghi",
        artifact: { url: "/api/artifacts/tenant-a/vid_ghi/c.mp4" },
      }),
    ).toBeUndefined();
    store.close();
  });

  it("marks jobs of a previous server instance as interrupted and still accepts their delivery", () => {
    const file = join(dir, "jobs.sqlite");
    const a = MediaJobStore.open(file, { serverInstance: "web-1" });
    const job = a.create(base);
    a.close();
    const b = MediaJobStore.open(file, { serverInstance: "web-2" });
    expect(b.get(job.jobId)).toMatchObject({
      status: "interrupted",
      recoveryState: "server_restarted",
    });
    const delivered = b.linkDelivered({
      tenantId: "tenant-a",
      kind: "video",
      workerJobId: "vid_late",
      artifact: { url: "/api/artifacts/tenant-a/vid_late/x.mp4", sha256: "abc" },
    });
    expect(delivered).toMatchObject({
      jobId: job.jobId,
      status: "delivered",
      recoveryState: "recovered_from_ingest",
    });
    b.close();
  });

  it("records completion with provenance and failure details; completion is final", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"));
    const job = store.create(base);
    store.markClientDisconnected("trace_1");
    expect(store.get(job.jobId)?.recoveryState).toBe("client_disconnected");
    const done = store.complete(job.jobId, {
      artifact: {
        url: "/api/artifacts/tenant-a/final/f.mp4",
        sha256: "deadbeef",
        mediaType: "video/mp4",
      },
      verified: true,
      retained: true,
      workerJobId: "vid_1",
      provenance: {
        projectId: "p1",
        taskId: "t1",
        artifactRecordId: "a1",
        artifactCaptureExecutionId: "e1",
      },
      result: {
        toolCallId: "call_1",
        name: "media_video_generate",
        success: true,
        output: "{}",
        metadata: { image_data: "x", ok: true },
      },
    });
    expect(done.status).toBe("completed");
    expect(done.finalized).toBe(true);
    expect(done.provenance.projectId).toBe("p1");
    expect(done.result?.metadata).toEqual({ ok: true });
    expect(store.fail(job.jobId, { code: "X", message: "late failure" }).status).toBe("completed");

    const failing = store.create({ ...base, toolCallId: "call_2" });
    const failed = store.fail(failing.jobId, { code: "GENERATION_FAILED", message: "boom" });
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "GENERATION_FAILED",
      errorMessage: "boom",
    });
    expect(store.listOpen("tenant-a")).toEqual([]);
    store.close();
  });

  it("failIfOpen transitions an open job exactly once and never touches terminal jobs", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"));
    const job = store.create(base);
    expect(store.failIfOpen(job.jobId, { code: "EXPIRED", message: "too old" })).toBe(true);
    expect(store.get(job.jobId)).toMatchObject({
      status: "failed",
      errorCode: "EXPIRED",
      errorMessage: "too old",
    });
    // A racing reconciler loses: the first recorded failure stands.
    expect(store.failIfOpen(job.jobId, { code: "OTHER", message: "second" })).toBe(false);
    expect(store.get(job.jobId)?.errorCode).toBe("EXPIRED");
    expect(store.failIfOpen("mj_missing", { code: "X", message: "x" })).toBe(false);

    const done = store.create({ ...base, toolCallId: "call_done" });
    store.complete(done.jobId, {
      artifact: { url: "/api/artifacts/tenant-a/final/f.mp4", mediaType: "video/mp4" },
      verified: true,
      retained: true,
    });
    expect(store.failIfOpen(done.jobId, { code: "LATE", message: "late" })).toBe(false);
    expect(store.get(done.jobId)?.status).toBe("completed");
    store.close();
  });

  it("sanitizes nested inline data", () => {
    expect(
      sanitizeForJournal({
        prompt: "x",
        image_data: "zzz",
        nested: { image_url: `data:image/png;base64,${"A".repeat(400)}`, keep: 1 },
      }),
    ).toEqual({ prompt: "x", nested: { image_url: "[inline data omitted]", keep: 1 } });
  });

  it("serializes recovery through an atomic claim and releases it for retries", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"), { serverInstance: "web_1" });
    const job = store.create({ ...base, toolCallId: "call_claim" });
    // Running jobs are not recoverable yet.
    expect(store.claimRecovery(job.jobId, 60_000)).toBe(false);
    store.linkDelivered({
      tenantId: "tenant-a",
      kind: "video",
      workerJobId: "vid_1",
      artifact: { url: "/api/artifacts/tenant-a/vid_1/a.mp4", sha256: "aa" },
    });
    expect(store.get(job.jobId)?.status).toBe("delivered");
    expect(store.claimRecovery(job.jobId, 60_000)).toBe(true);
    // A concurrent poll loses the race ...
    expect(store.claimRecovery(job.jobId, 60_000)).toBe(false);
    // ... until the claim is released (bytes not on disk yet) or becomes stale.
    store.releaseRecoveryClaim(job.jobId);
    expect(store.claimRecovery(job.jobId, 60_000)).toBe(true);
    expect(store.claimRecovery(job.jobId, 0)).toBe(true);
    store.close();
  });

  it("upgrades journals written by earlier builds without rewriting their rows", () => {
    const file = join(dir, "legacy.sqlite");
    // Journal created by the first release: no recovery claim columns, provider/model unset.
    const legacy = MediaJobStore.open(file, { serverInstance: "web_old" });
    const job = legacy.create({ ...base, toolCallId: "call_legacy", provider: null });
    legacy.close();
    const raw = new DatabaseSync(file);
    raw.exec("ALTER TABLE media_jobs DROP COLUMN recovery_claimed_at");
    raw.exec("ALTER TABLE media_jobs DROP COLUMN recovery_claimed_by");
    raw.prepare("UPDATE media_jobs SET provider=NULL, model=NULL WHERE job_id=?").run(job.jobId);
    raw.close();

    const upgraded = MediaJobStore.open(file, { serverInstance: "web_new" });
    const inspector = new DatabaseSync(file);
    let columns: string[];
    try {
      columns = (
        inspector.prepare("PRAGMA table_info(media_jobs)").all() as Array<{ name: string }>
      ).map((column) => column.name);
    } finally {
      inspector.close();
    }
    expect(columns).toEqual(expect.arrayContaining(["recovery_claimed_at", "recovery_claimed_by"]));
    const row = upgraded.get(job.jobId)!;
    // Provider is implied by the tool; the model stays unknown rather than being invented.
    expect(row.provider).toBe(MEDIA_PROVIDER);
    expect(row.model).toBeNull();
    expect(row.prompt).toBe(job.prompt);
    expect(row.status).toBe("interrupted"); // orphaned by the restart, as before
    // Every new job records its provider even when the caller omits it.
    expect(upgraded.create({ ...base, toolCallId: "call_new" }).provider).toBe(MEDIA_PROVIDER);
    upgraded.close();
  });

  it("records provider progress monotonically, clamped to 0-100, only while open", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"), { serverInstance: "web-1" });
    const job = store.create({ ...base, toolCallId: "call_progress" });
    expect(job.progress).toBeNull();
    expect(store.recordProgress(job.jobId, 42.4)).toBe(true);
    expect(store.get(job.jobId)?.progress).toBe(42);
    // Out-of-order reads never move progress backwards.
    expect(store.recordProgress(job.jobId, 10)).toBe(false);
    expect(store.get(job.jobId)?.progress).toBe(42);
    expect(store.recordProgress(job.jobId, 250)).toBe(true);
    expect(store.get(job.jobId)?.progress).toBe(100);
    expect(store.recordProgress(job.jobId, Number.NaN)).toBe(false);
    // Terminal jobs no longer accept progress.
    store.fail(job.jobId, { code: "X", message: "failed" });
    expect(store.recordProgress(job.jobId, 55)).toBe(false);
    store.close();
  });

  it("adds the progress column to journals written before it existed", () => {
    const file = join(dir, "legacy-progress.sqlite");
    const legacy = MediaJobStore.open(file, { serverInstance: "web_old" });
    const job = legacy.create({ ...base, toolCallId: "call_legacy_progress" });
    legacy.close();
    const raw = new DatabaseSync(file);
    raw.exec("ALTER TABLE media_jobs DROP COLUMN progress");
    raw.close();
    const upgraded = MediaJobStore.open(file, { serverInstance: "web_new" });
    expect(upgraded.get(job.jobId)?.progress).toBeNull();
    expect(upgraded.recordProgress(job.jobId, 30)).toBe(true);
    expect(upgraded.get(job.jobId)?.progress).toBe(30);
    upgraded.close();
  });

  it("scans open jobs by provider across tenants and reads conversation history owner-scoped", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"), { serverInstance: "web-1" });
    const langdock = { provider: "langdock-heygen" };
    const mine = store.create({
      ...base,
      toolCallId: "call_mine",
      conversationId: "conv-1",
      ...langdock,
    });
    const otherTenant = store.create({
      tenantId: "tenant-b",
      userId: "bob",
      traceId: "trace_2",
      toolCallId: "call_bob",
      toolName: "media_video_generate",
      conversationId: "conv-1",
      arguments: { prompt: "bob video" },
      ...langdock,
    });
    const gpu = store.create({ ...base, toolCallId: "call_gpu", conversationId: "conv-1" });
    const done = store.create({
      ...base,
      toolCallId: "call_done",
      conversationId: "conv-1",
      ...langdock,
    });
    store.complete(done.jobId, {
      artifact: { url: "/api/artifacts/tenant-a/langdock-video/v.mp4" },
      verified: true,
      retained: true,
    });

    const open = store.listOpenByProvider("langdock-heygen");
    expect(open.map((j) => j.jobId).sort()).toEqual([mine.jobId, otherTenant.jobId].sort());
    // Each scanned job carries its own scope for reconciliation.
    expect(open.find((j) => j.jobId === otherTenant.jobId)).toMatchObject({
      tenantId: "tenant-b",
      userId: "bob",
    });

    // Conversation history spans providers; provider filtering is the caller's job.
    const history = store.findForConversation(scope, "conv-1");
    expect(history.map((j) => j.jobId)).toEqual([mine.jobId, gpu.jobId, done.jobId]);
    // Another user in the same tenant sees nothing of this conversation.
    expect(
      store.findForConversation({ tenantId: "tenant-a", userId: "mallory" }, "conv-1"),
    ).toEqual([]);
    store.close();
  });

  it("records audit usage events copied from the job row, facts only", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"), { serverInstance: "web-1" });
    const job = store.create({
      ...base,
      toolCallId: "call_audit",
      conversationId: "conv-audit",
      provider: "langdock-heygen",
      arguments: { prompt: "audit video", durationSeconds: 30 },
    });
    const submitted = store.recordJobEvent({
      jobId: job.jobId,
      eventType: "submitted",
      detail: { parameters: { durationSeconds: 30, aspectRatio: "9:16" } },
    });
    expect(submitted).toMatchObject({
      jobId: job.jobId,
      tenantId: "tenant-a",
      userId: "alice",
      conversationId: "conv-audit",
      eventType: "submitted",
      provider: "langdock-heygen",
      providerSessionId: null,
      workerJobId: null,
      durationSeconds: null,
      artifactBytes: null,
    });
    store.recordJobEvent({
      jobId: job.jobId,
      eventType: "completed",
      durationSeconds: 32.4963,
      artifactBytes: 8_824_287,
    });
    const events = store.listJobEvents(job.jobId);
    expect(events.map((e) => e.eventType)).toEqual(["submitted", "completed"]);
    expect(events[1]).toMatchObject({ durationSeconds: 32.4963, artifactBytes: 8_824_287 });
    // No cost field exists anywhere on the recorded events.
    for (const event of events) expect(event).not.toHaveProperty("cost");
    expect(store.listTenantEventsSince("tenant-a", 0).map((e) => e.jobId)).toEqual([
      job.jobId,
      job.jobId,
    ]);
    expect(store.listTenantEventsSince("tenant-b", 0)).toEqual([]);
    // Unknown jobs record nothing.
    expect(store.recordJobEvent({ jobId: "mj_missing", eventType: "submitted" })).toBeUndefined();
    store.close();
  });

  it("counts provider submissions per tenant since a timestamp", () => {
    const store = MediaJobStore.open(join(dir, "jobs.sqlite"), { serverInstance: "web-1" });
    const before = Date.now();
    store.create({ ...base, toolCallId: "call_c1", provider: "langdock-heygen" });
    store.create({ ...base, toolCallId: "call_c2", provider: "langdock-heygen" });
    store.create({
      tenantId: "tenant-b",
      userId: "bob",
      traceId: "trace_2",
      toolCallId: "call_c3",
      toolName: "media_video_generate",
      arguments: { prompt: "x" },
      provider: "langdock-heygen",
    });
    store.create({ ...base, toolCallId: "call_c4" });
    expect(store.countProviderJobsSince("tenant-a", "langdock-heygen", before)).toBe(2);
    expect(store.countProviderJobsSince("tenant-b", "langdock-heygen", before)).toBe(1);
    expect(store.countProviderJobsSince("tenant-a", "langdock-heygen", Date.now() + 60_000)).toBe(
      0,
    );
    store.close();
  });
});
