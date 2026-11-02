import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { ModelGateway } from "@orbaagent/model-gateway";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readArtifact } from "../../artifacts/[workspace]/[bundle]/[...relPath]/route";
import { POST as chat } from "../../chat/route";
import { POST as ingest } from "../../internal/media/ingest/route";
import { GET as readProject } from "../../projects/[projectId]/route";
import { GET as jobsGet } from "./route";
import { getMediaJobStore, resetMediaJobStores } from "@/lib/media-jobs/store";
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

  it("recovers a video job interrupted by a server restart when the worker delivers afterwards, retains it and serves the playable MP4", async () => {
    // Job accepted by a previous web process ...
    const before = getMediaJobStore()!;
    const job = before.create({
      ...scopeA,
      traceId: "trace_restart_1",
      requestId: "trace_client_restart",
      toolCallId: "video-call-1",
      toolName: "media_video_generate",
      arguments: { prompt: "a cat riding a bicycle", duration_seconds: 5 },
    });
    expect(job.status).toBe("running");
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
    const delivered = await deliver("a", "vid_worker42", mp4, "clip.mp4", {
      kind: "video",
      model: "wan2.2-i2v",
      parameters: { prompt: "a cat riding a bicycle, cinematic" },
      sha256: hash(mp4),
    });
    expect(delivered.mediaJobId).toBe(job.jobId);
    expect(after.get(job.jobId)).toMatchObject({
      status: "delivered",
      workerJobId: "vid_worker42",
      recoveryState: "recovered_from_ingest",
    });

    // Recovery read verifies, retains in Projects and reports the clip.
    const res = await jobs("requestId=trace_client_restart", "caller-a");
    expect(res.status).toBe(200);
    const recovered = (await res.json()).jobs[0];
    expect(recovered).toMatchObject({
      status: "completed",
      kind: "video",
      terminal: true,
      workerJobId: "vid_worker42",
      model: "wan2.2-i2v",
      artifact: {
        url: delivered.url,
        sha256: hash(mp4),
        mediaType: "video/mp4",
        verified: true,
        retained: true,
        finalized: false,
      },
    });
    expect(recovered.toolResult).toMatchObject({
      toolCallId: "video-call-1",
      name: "media_video_generate",
      success: true,
    });
    expect(JSON.parse(recovered.toolResult.output)).toMatchObject({
      artifactUrl: delivered.url,
      recovered: true,
    });
    // Idempotent: a second poll does not create another project.
    const again = (await (await jobs("traceId=trace_restart_1", "caller-a")).json()).jobs[0];
    expect(again.artifact.projectId).toBe(recovered.artifact.projectId);

    const project = await readProject(authed("https://orbaagent.dev/api/projects/x", "caller-a"), {
      params: Promise.resolve({ projectId: recovered.artifact.projectId }),
    });
    expect(project.status).toBe(200);
    const projectData = await project.json();
    expect(projectData.artifacts[0]).toMatchObject({ url: delivered.url, sha256: hash(mp4) });

    const clip = await artifact(delivered.url, "caller-a");
    expect(clip.status).toBe(200);
    expect(clip.headers.get("content-type")).toContain("video/mp4");
    const bytes = Buffer.from(await clip.arrayBuffer());
    expect(bytes).toEqual(mp4);
    expect(bytes.subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect((await artifact(delivered.url, "caller-b")).status).toBe(403);
    expect((await jobs("traceId=trace_restart_1", "caller-b")).status).toBe(404);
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
