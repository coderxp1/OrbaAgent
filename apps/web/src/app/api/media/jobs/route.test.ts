import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getMediaJobStore, resetMediaJobStores } from "@/lib/media-jobs/store";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import {
  finalizeDeliveredVideo,
  probeVideoFile,
} from "@orbaagent/agent-runtime/media-video-finalize";
import { ModelGateway } from "@orbaagent/model-gateway";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readArtifact } from "../../artifacts/[workspace]/[bundle]/[...relPath]/route";
import { POST as chat } from "../../chat/route";
import { POST as ingest } from "../../internal/media/ingest/route";
import { GET as readProject } from "../../projects/[projectId]/route";
import { GET as jobsGet } from "./route";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
// Minimal ISO-BMFF container: ftyp(isom) + free box. Enough for the sniffers
// and the journal's magic-byte check; retrieval is compared byte for byte.
const mp4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2mp41", "latin1"),
  Buffer.from([0, 0, 0, 0x10]),
  Buffer.from("free", "latin1"),
  Buffer.alloc(8, 0x11),
]);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const execFileAsync = promisify(execFile);
// A genuine (tiny) H.264 clip rendered by ffmpeg, so the real audiovisual
// finalization pipeline can run on it. Tests depending on it are skipped
// where ffmpeg is not installed.
let realMp4: Buffer | undefined;
beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "media-jobs-clip-"));
  try {
    const file = join(dir, "clip.mp4");
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=16",
      "-t",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      file,
    ]);
    realMp4 = await readFile(file);
  } catch {
    realMp4 = undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
const INGEST = "synthetic-worker-ingest-secret-long-enough";
const scopeA = { tenantId: "a", userId: "alice" };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "media-jobs-route-"));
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
  vi.stubEnv("ORBA_TENANT_ID", "a");
  vi.stubEnv("ORBA_TENANTS", "a,b");
  vi.stubEnv("GITHUB_TOKEN", undefined);
  vi.stubEnv("MEDIA_WORKER_ENABLED", "true");
  vi.stubEnv("MEDIA_WORKER_URL", "http://127.0.0.1:8190");
  vi.stubEnv("MEDIA_WORKER_TOKEN", "synthetic-worker-token");
  vi.stubEnv("ORBA_INTERNAL_INGEST_TOKEN", INGEST);
  const dbFile = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(dbFile, { scope: scopeA, authorize: () => true }).close();
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", dbFile);
  vi.stubEnv("ORBA_MEDIA_JOBS_DB_FILE", join(root, "media-jobs.sqlite"));
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const authed = (url: string, key?: string, init?: RequestInit) =>
  new Request(url, {
    ...init,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
const jobs = (query: string, key?: string) =>
  jobsGet(authed(`https://orbaagent.dev/api/media/jobs?${query}`, key));
const artifact = (url: string, key: string) => {
  const [workspace, bundle, ...relPath] = url
    .slice("/api/artifacts/".length)
    .split("/")
    .map(decodeURIComponent);
  return readArtifact(authed(`https://orbaagent.dev${url}`, key), {
    params: Promise.resolve({ workspace, bundle, relPath }),
  });
};
const deliver = async (
  workspace: string,
  bundle: string,
  file: Buffer,
  name: string,
  metadata?: object,
) => {
  const form = new FormData();
  form.append("workspace", workspace);
  form.append("bundle", bundle);
  if (metadata) form.append("metadata", JSON.stringify(metadata));
  form.append("file", new File([new Uint8Array(file)], name));
  const response = await ingest(
    new Request("https://orbaagent.dev/api/internal/media/ingest", {
      method: "POST",
      headers: { authorization: `Bearer ${INGEST}` },
      body: form,
    }),
  );
  expect(response.status).toBe(201);
  return (await response.json()) as {
    url: string;
    bundle: string;
    name: string;
    mediaJobId?: string;
  };
};
const until = async <T>(probe: () => Promise<T | undefined>, ms = 8000): Promise<T> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("condition not met in time");
};

describe("durable media jobs: connection-independent processing and authenticated recovery", () => {
  // The two chat-driven tests in this describe create and exercise
  // media jobs through the chat route's gateway (orchestrator)
  // path, whose media tool journals the job from tool-call start.
  // Since 56f8b28 the authenticated chat route defaults to the
  // Langdock-primary branch and never invokes the mocked gateway,
  // so pin the ORBA_LANGDOCK_PRIMARY_ENABLED emergency off-switch
  // off (lib/langdock-primary.ts) for this describe. The remaining
  // tests drive the job store and ingest directly and are
  // unaffected by the switch.
  beforeEach(() => {
    vi.stubEnv("ORBA_LANGDOCK_PRIMARY_ENABLED", "false");
  });
  it("keeps processing after the client disconnects, retains the artifact in Projects and serves recovery only to the owner", async () => {
    let turn = 0;
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      if (++turn === 1)
        yield {
          type: "tool_call_start",
          traceId: req.trace.traceId,
          toolCall: {
            id: "disconnect-image-call",
            name: "media_image_generate",
            arguments: { prompt: "a red apple", width: 512, height: 512 },
          },
        };
      else yield { type: "text_delta", traceId: req.trace.traceId, textDelta: "Done." };
    });
    let releaseWorker!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let workerSubmissions = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health"))
          return Response.json({
            worker: "healthy",
            generation_backend: "diffusers",
            capabilities: { image_generation: true },
          });
        if (!url.endsWith("/api/generate/image")) throw new Error(`Unexpected network call ${url}`);
        workerSubmissions++;
        const job = JSON.parse(String(init?.body));
        await gate; // the phone is already gone when the GPU finishes
        const delivered = await deliver(job.workspace, "img_worker1", png, "image.png", {
          kind: "image",
          parameters: { prompt: job.prompt },
        });
        return Response.json({
          status: "COMPLETED",
          jobId: "img_worker1",
          delivered: true,
          artifact_url: delivered.url,
          sha256: hash(png),
          model: job.model,
        });
      }),
    );

    const response = await chat(
      authed("https://orbaagent.dev/api/chat", "caller-a", {
        method: "POST",
        body: JSON.stringify({
          messages: [{ role: "user", content: "Generate an image of a red apple" }],
          trace: { traceId: "trace_client_abc123", conversationId: "conv-1" },
        }),
      }),
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let head = "";
    while (!head.includes("data: {")) {
      const { value, done } = await reader.read();
      if (done) break;
      head += decoder.decode(value, { stream: true });
    }
    const firstEvent = JSON.parse(
      head
        .split("\n")
        .find((l) => l.startsWith("data: {"))!
        .slice(6),
    );
    const serverTraceId: string = firstEvent.traceId;
    expect(serverTraceId).toMatch(/^trace_/);

    // The job exists from tool-call start, before the worker answered.
    const accepted = await until(async () => {
      const res = await jobs("requestId=trace_client_abc123", "caller-a");
      if (res.status !== 200) return undefined;
      const data = await res.json();
      return data.jobs?.[0]?.status === "running" ? data.jobs[0] : undefined;
    });
    expect(accepted.traceId).toBe(serverTraceId);
    expect(accepted.toolCall.arguments.prompt).toBe("a red apple");

    // Client disconnects mid-generation (iOS idle timeout, tab closed, ...).
    await reader.cancel();
    releaseWorker();

    const completed = await until(async () => {
      const res = await jobs(`traceId=${serverTraceId}`, "caller-a");
      const data = await res.json();
      return data.jobs?.[0]?.status === "completed" ? data.jobs[0] : undefined;
    });
    expect(workerSubmissions).toBe(1);
    expect(completed).toMatchObject({
      kind: "image",
      terminal: true,
      recoveryState: "client_disconnected",
      workerJobId: "img_worker1",
      artifact: { verified: true, retained: true, finalized: true, sha256: hash(png) },
    });
    expect(completed.artifact.url).toMatch(/^\/api\/artifacts\/a\/img_worker1\//);
    expect(completed.toolResult.success).toBe(true);
    expect(JSON.parse(completed.toolResult.output).artifactUrl).toBe(completed.artifact.url);
    expect(completed.toolResult.metadata.projectId).toBe(completed.artifact.projectId);

    // Projects received the verified artifact although nobody consumed the stream.
    const project = await readProject(authed("https://orbaagent.dev/api/projects/x", "caller-a"), {
      params: Promise.resolve({ projectId: completed.artifact.projectId }),
    });
    expect(project.status).toBe(200);
    const projectData = await project.json();
    expect(projectData.artifacts[0]).toMatchObject({
      url: completed.artifact.url,
      sha256: hash(png),
    });

    // Retrieval: owner 200 with the exact bytes; other tenant 403; other user 404.
    const owner = await artifact(completed.artifact.url, "caller-a");
    expect(owner.status).toBe(200);
    expect(Buffer.from(await owner.arrayBuffer())).toEqual(png);
    expect((await artifact(completed.artifact.url, "caller-b")).status).toBe(403);
    expect((await artifact(completed.artifact.url, "caller-c")).status).toBe(404);

    // Recovery API guard: cross-tenant and other-user lookups are 404, anonymous 401.
    expect((await jobs(`traceId=${serverTraceId}`, "caller-b")).status).toBe(404);
    expect((await jobs(`traceId=${serverTraceId}`, "caller-c")).status).toBe(404);
    expect((await jobs("requestId=trace_client_abc123", "caller-b")).status).toBe(404);
    expect((await jobs(`traceId=${serverTraceId}`)).status).toBe(401);
    expect((await jobs("", "caller-a")).status).toBe(400);
    const body = await (await jobs(`traceId=${serverTraceId}`, "caller-a")).json();
    expect(JSON.stringify(body)).not.toContain("serverInstance");
  });

  it("recovers a video job interrupted by a server restart when the worker delivers afterwards: finalizes, retains and serves the playable MP4", async (ctx) => {
    if (!realMp4) return ctx.skip();
    const clipBytes = realMp4;
    // Job accepted by a previous web process ...
    const before = getMediaJobStore()!;
    const job = before.create({
      ...scopeA,
      traceId: "trace_restart_1",
      requestId: "trace_client_restart",
      toolCallId: "video-call-1",
      toolName: "media_video_generate",
      arguments: { prompt: "a cat riding a bicycle", duration_seconds: 2 },
    });
    expect(job.status).toBe("running");
    expect(job.provider).toBe("orba-media-worker");
    // ... which restarts (new server instance opens the same journal).
    resetMediaJobStores();
    const after = getMediaJobStore()!;
    expect(after.get(job.jobId)).toMatchObject({
      status: "interrupted",
      recoveryState: "server_restarted",
    });
    const interrupted = await (await jobs("traceId=trace_restart_1", "caller-a")).json();
    expect(interrupted.jobs[0]).toMatchObject({
      status: "interrupted",
      terminal: false,
      artifact: null,
    });

    // The GPU worker is unaffected and pushes the finished clip through ingest.
    const delivered = await deliver("a", "vid_worker42", clipBytes, "clip.mp4", {
      kind: "video",
      model: "legacy-model",
      parameters: { prompt: "a cat riding a bicycle, cinematic" },
      sha256: hash(clipBytes),
    });
    expect(delivered.mediaJobId).toBe(job.jobId);
    expect(after.get(job.jobId)).toMatchObject({
      status: "delivered",
      workerJobId: "vid_worker42",
      recoveryState: "recovered_from_ingest",
      model: "legacy-model",
    });

    // Recovery read runs the full finalization pipeline, retains in Projects and reports the clip.
    const res = await jobs("requestId=trace_client_restart", "caller-a");
    expect(res.status).toBe(200);
    const recovered = (await res.json()).jobs[0];
    expect(recovered).toMatchObject({
      status: "completed",
      kind: "video",
      terminal: true,
      workerJobId: "vid_worker42",
      provider: "orba-media-worker",
      model: "legacy-model",
      artifact: {
        mediaType: "video/mp4",
        verified: true,
        retained: true,
        finalized: true,
      },
    });
    // The finalized file is a new artifact in the same tenant/bundle, not the raw worker clip.
    expect(recovered.artifact.url).not.toBe(delivered.url);
    expect(recovered.artifact.url.startsWith("/api/artifacts/a/vid_worker42/")).toBe(true);
    expect(recovered.toolResult).toMatchObject({
      toolCallId: "video-call-1",
      name: "media_video_generate",
      success: true,
      metadata: { audiovisualFinalized: true, provider: "orba-media-worker", model: "legacy-model" },
    });
    expect(JSON.parse(recovered.toolResult.output)).toMatchObject({
      artifactUrl: recovered.artifact.url,
      recovered: true,
      finalized: true,
    });
    // Idempotent: a second poll does not create another project or re-run the pipeline.
    const again = (await (await jobs("traceId=trace_restart_1", "caller-a")).json()).jobs[0];
    expect(again.artifact.projectId).toBe(recovered.artifact.projectId);
    expect(again.artifact.url).toBe(recovered.artifact.url);

    const project = await readProject(authed("https://orbaagent.dev/api/projects/x", "caller-a"), {
      params: Promise.resolve({ projectId: recovered.artifact.projectId }),
    });
    expect(project.status).toBe(200);
    const projectData = await project.json();
    expect(projectData.artifacts[0]).toMatchObject({
      url: recovered.artifact.url,
      sha256: recovered.artifact.sha256,
    });

    const clip = await artifact(recovered.artifact.url, "caller-a");
    expect(clip.status).toBe(200);
    expect(clip.headers.get("content-type")).toContain("video/mp4");
    const bytes = Buffer.from(await clip.arrayBuffer());
    expect(hash(bytes)).toBe(recovered.artifact.sha256);
    expect(bytes.subarray(4, 8).toString("latin1")).toBe("ftyp");
    // Finalized to the requested duration and the planned 16:9 dimensions.
    const probeFile = join(root, "probe-restart.mp4");
    await writeFile(probeFile, bytes);
    const probe = await probeVideoFile(probeFile);
    expect(probe).toMatchObject({ width: 1280, height: 720 });
    expect(probe.duration).toBeGreaterThan(1.8);
    expect(probe.duration).toBeLessThan(2.3);
    expect((await artifact(recovered.artifact.url, "caller-b")).status).toBe(403);
    expect((await jobs("traceId=trace_restart_1", "caller-b")).status).toBe(404);
  });

  it("produces equivalent finalized artifacts for normal completion, client-disconnect recovery and server-restart recovery", async (ctx) => {
    if (!realMp4) return ctx.skip();
    const clipBytes = realMp4;
    const args = {
      prompt: "a quiet forest stream at dawn",
      duration_seconds: 2,
      orientation: "vertical",
    };
    const probeOf = async (url: string, key: string | null = "caller-a") => {
      let bytes: Buffer;
      if (key) {
        // Served through the authenticated artifact route (retained artifacts only).
        const res = await artifact(url, key);
        expect(res.status).toBe(200);
        bytes = Buffer.from(await res.arrayBuffer());
      } else {
        // The reference run is not retained in Projects, so read it from the tenant directory.
        bytes = await readFile(
          join(root, ...url.slice("/api/artifacts/".length).split("/").map(decodeURIComponent)),
        );
      }
      const file = join(root, `probe-${hash(url).slice(0, 8)}.mp4`);
      await writeFile(file, bytes);
      const probe = await probeVideoFile(file);
      return {
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        duration: Math.round((probe.duration ?? 0) * 10) / 10,
        hasAudioStream: probe.hasAudioStream,
        bytes: bytes.length,
      };
    };

    // 1. Normal completion: the tool's own pipeline on a worker delivery.
    const normalRaw = await deliver("a", "vid_normal", clipBytes, "clip.mp4", { kind: "video" });
    const normal = await finalizeDeliveredVideo({
      rawArtifactUrl: normalRaw.url,
      tenantId: "a",
      bundle: "vid_normal",
      prompt: args.prompt,
      args,
      rawHasAudio: false,
      rawSha256: hash(clipBytes),
    });
    expect(normal.finalized).toBe(true);
    expect(normal.verification.verified).toBe(true);

    // 2. Client disconnected; the owning process finished the delivery but died before
    //    finalizing (stale `delivered` job from another server instance).
    const first = getMediaJobStore()!;
    const disconnected = first.create({
      ...scopeA,
      traceId: "trace_eq_disconnect",
      toolCallId: "call-eq-1",
      toolName: "media_video_generate",
      arguments: args,
    });
    first.markClientDisconnected("trace_eq_disconnect");
    await deliver("a", "vid_eq_disc", clipBytes, "clip.mp4", {
      kind: "video",
      model: "legacy-model",
      sha256: hash(clipBytes),
    });
    expect(first.get(disconnected.jobId)?.status).toBe("delivered");
    resetMediaJobStores(); // the owner is gone
    const disconnectRecovered = (
      await (await jobs("traceId=trace_eq_disconnect", "caller-a")).json()
    ).jobs[0];

    // 3. Server restarted while the worker was still rendering.
    const second = getMediaJobStore()!;
    const restarted = second.create({
      ...scopeA,
      traceId: "trace_eq_restart",
      toolCallId: "call-eq-2",
      toolName: "media_video_generate",
      arguments: args,
    });
    resetMediaJobStores();
    expect(getMediaJobStore()!.get(restarted.jobId)?.status).toBe("interrupted");
    await deliver("a", "vid_eq_restart", clipBytes, "clip.mp4", {
      kind: "video",
      model: "legacy-model",
      sha256: hash(clipBytes),
    });
    const restartRecovered = (await (await jobs("traceId=trace_eq_restart", "caller-a")).json())
      .jobs[0];

    for (const recovered of [disconnectRecovered, restartRecovered]) {
      expect(recovered).toMatchObject({
        status: "completed",
        provider: "orba-media-worker",
        model: "legacy-model",
        artifact: { verified: true, retained: true, finalized: true },
      });
      expect(recovered.toolResult.metadata).toMatchObject({
        audiovisualFinalized: true,
        isVertical: true,
        aspectRatio: "9:16",
        resolution: "720x1280",
        hasAudio: Boolean(normal.metadata.hasAudio),
      });
    }
    expect(disconnectRecovered.recoveryState).toBe("client_disconnected");
    expect(restartRecovered.recoveryState).toBe("recovered_from_ingest");

    const reference = await probeOf(normal.artifactUrl, null);
    const viaDisconnect = await probeOf(disconnectRecovered.artifact.url);
    const viaRestart = await probeOf(restartRecovered.artifact.url);
    expect(reference).toMatchObject({ width: 720, height: 1280, duration: 2 });
    const { bytes: refBytes, ...refShape } = reference;
    const { bytes: discBytes, ...discShape } = viaDisconnect;
    const { bytes: restBytes, ...restShape } = viaRestart;
    expect(discShape).toEqual(refShape);
    expect(restShape).toEqual(refShape);
    // Same encoder settings on the same input: sizes agree within container jitter.
    expect(Math.abs(discBytes - refBytes) / refBytes).toBeLessThan(0.05);
    expect(Math.abs(restBytes - refBytes) / refBytes).toBeLessThan(0.05);
    // All three retained in the owner's Projects, none visible to another tenant.
    expect(disconnectRecovered.artifact.projectId).toBeTruthy();
    expect(restartRecovered.artifact.projectId).toBeTruthy();
    expect((await artifact(restartRecovered.artifact.url, "caller-b")).status).toBe(403);
  });

  it("reports a fresh delivery of a live job as non-terminal instead of pre-empting its finalisation", async () => {
    const store = getMediaJobStore()!;
    store.create({
      ...scopeA,
      traceId: "trace_live_1",
      toolCallId: "live-call",
      toolName: "media_video_generate",
      arguments: { prompt: "live" },
    });
    const delivered = await deliver("a", "vid_live", mp4, "clip.mp4", { kind: "video" });
    expect(delivered.mediaJobId).toBeTruthy();
    const body = await (await jobs("traceId=trace_live_1", "caller-a")).json();
    expect(body.jobs[0]).toMatchObject({ status: "delivered", terminal: false, artifact: null });
    // Not retained yet: the owning chat loop is expected to finish the job.
    expect((await artifact(delivered.url, "caller-a")).status).toBe(404);
  });

  it("does not link a delivery to a job of another tenant or kind", async () => {
    const store = getMediaJobStore()!;
    const job = store.create({
      tenantId: "b",
      userId: "bob",
      traceId: "trace_b_1",
      toolCallId: "b-call",
      toolName: "media_video_generate",
      arguments: { prompt: "x" },
    });
    const delivered = await deliver("a", "vid_other", mp4, "clip.mp4", { kind: "video" });
    expect(delivered.mediaJobId).toBeUndefined();
    expect(store.get(job.jobId)?.status).toBe("running");
  });

  it("inlines the uploaded photo for the provider instead of handing it a protected URL", async () => {
    await mkdir(join(root, "a", "upload_7"), { recursive: true });
    await writeFile(join(root, "a", "upload_7", "me.png"), png);
    const artifactId = Buffer.from(JSON.stringify({ w: "a", b: "upload_7", p: "me.png" })).toString(
      "base64url",
    );
    const seen: unknown[] = [];
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      seen.push(req.messages);
      yield { type: "text_delta", traceId: req.trace.traceId, textDelta: "I can see the photo." };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("no network expected");
      }),
    );
    const response = await chat(
      authed("https://orbaagent.dev/api/chat", "caller-a", {
        method: "POST",
        body: JSON.stringify({
          messages: [{ role: "user", content: "Describe my photo" }],
          attachments: [{ artifactId, name: "me.png", type: "image/png", size: png.length }],
          trace: { traceId: "trace_client_photo" },
        }),
      }),
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(seen.length).toBeGreaterThan(0);
    const providerMessages = seen[0] as Array<{ role: string; content: unknown }>;
    const user = providerMessages.filter((m) => m.role === "user").pop()!;
    const parts = user.content as Array<{
      type: string;
      image_url?: { url: string };
      text?: string;
    }>;
    const image = parts.find((p) => p.type === "image_url");
    expect(image?.image_url?.url).toBe(`data:image/png;base64,${png.toString("base64")}`);
    // No image part handed to the provider points at a protected artifact route.
    for (const message of providerMessages) {
      if (!Array.isArray(message.content)) continue;
      for (const part of message.content as Array<{ type: string; image_url?: { url: string } }>)
        if (part.type === "image_url") expect(part.image_url?.url).not.toContain("/api/artifacts/");
    }
    expect(parts.find((p) => p.type === "text")?.text).toContain("Describe my photo");
  });
});
