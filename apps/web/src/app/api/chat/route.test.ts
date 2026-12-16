import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetMediaJobStores } from "@/lib/media-jobs/store";
import { ShellTool } from "@orbaagent/agent-runtime";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { ModelGateway } from "@orbaagent/model-gateway";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as ingest } from "../internal/media/ingest/route";
import { GET as readProject } from "../projects/[projectId]/route";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { GET as readArtifact } from "../artifacts/[workspace]/[bundle]/[...relPath]/route";
import { POST } from "./route";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const workerModel = "stabilityai/stable-diffusion-xl-base-1.0";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "m0-chat-image-"));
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
  vi.stubEnv("GITHUB_TOKEN", undefined);
  vi.stubEnv("MEDIA_WORKER_ENABLED", "true");
  vi.stubEnv("MEDIA_WORKER_URL", "http://127.0.0.1:8190");
  vi.stubEnv("MEDIA_WORKER_TOKEN", "synthetic-worker-token");
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const request = (body: object, key = "caller-a") =>
  new Request("https://orbaagent.dev/api/chat", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
describe("Authenticated chat to verified image delivery (worker/model stubs)", () => {
  // These tests exercise the gateway (orchestrator) media path: the
  // ToolRegistry media tools, the media worker and verified ingest.
  // Since 56f8b28 ("Langdock agents become the primary chat
  // intelligence") every authenticated turn defaults to the
  // Langdock-primary branch, which never builds that registry, so
  // the mocked ModelGateway below was never reached. The gateway
  // path remains the supported fallback behind the
  // ORBA_LANGDOCK_PRIMARY_ENABLED emergency off-switch
  // (lib/langdock-primary.ts: "the variable exists only as an
  // emergency off-switch"), so the harness pins the switch off to
  // test the path these tests were written for.
  beforeEach(() => {
    vi.stubEnv("ORBA_LANGDOCK_PRIMARY_ENABLED", "false");
  });
  it("preserves SDXL settings and delivers the actual verified fixture only to its tenant", async () => {
    let turn = 0;
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      if (++turn === 1)
        yield {
          type: "tool_call_start",
          traceId: req.trace.traceId,
          toolCall: {
            id: "image-call",
            name: "media_image_generate",
            arguments: { prompt: "a red apple", width: 512, height: 512 },
          },
        };
      else
        yield {
          type: "text_delta",
          traceId: req.trace.traceId,
          textDelta: "The verified image is attached.",
        };
    });
    const jobs: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health"))
          return Response.json({
            worker: "healthy",
            generation_backend: "diffusers",
            models: { image: { model_id: workerModel } },
            capabilities: { image_generation: true, video_generation: false },
          });
        if (url.endsWith("/api/generate/image")) {
          const job = JSON.parse(String(init?.body));
          jobs.push(job);
          await mkdir(join(root, job.workspace, "image-job"), { recursive: true });
          await writeFile(join(root, job.workspace, "image-job", "image.png"), png);
          return Response.json({
            status: "COMPLETED",
            delivered: true,
            artifact_url: `/api/artifacts/${job.workspace}/image-job/image.png`,
            sha256: hash(png),
            model: job.model,
          });
        }
        throw new Error("Unexpected network call");
      }),
    );
    const response = await POST(
      request({
        messages: [{ role: "user", content: "Generate an image of a red apple" }],
        trace: { tenantId: "victim", userId: "forged", agentRunId: "forged" },
      }),
    );
    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].workspace).toBe("a");
    expect(jobs[0].model).toBe(workerModel);
    expect(jobs[0].steps).toBe(50);
    expect(stream).toContain("/api/artifacts/a/image-job/image.png");
    expect(stream).toContain('"verified":true');
    const routeContext = {
      params: Promise.resolve({ workspace: "a", bundle: "image-job", relPath: ["image.png"] }),
    };
    const authorized = await readArtifact(
      new Request("https://orbaagent.dev/api/artifacts/a/image-job/image.png", {
        headers: { authorization: "Bearer caller-a" },
      }) as never,
      routeContext,
    );
    expect(authorized.status).toBe(200);
    expect(Buffer.from(await authorized.arrayBuffer())).toEqual(png);
    const denied = await readArtifact(
      new Request("https://orbaagent.dev/api/artifacts/a/image-job/image.png", {
        headers: { authorization: "Bearer caller-b" },
      }) as never,
      routeContext,
    );
    expect(denied.status).toBe(403);
  });
  it("rejects another tenant's attachment before hydration or model execution", async () => {
    const model = vi.spyOn(ModelGateway.prototype, "streamChat");
    const artifactId = Buffer.from(JSON.stringify({ w: "b", b: "job", p: "private.png" })).toString(
      "base64url",
    );
    const response = await POST(
      request({
        messages: [{ role: "user", content: "Describe image" }],
        attachments: [{ artifactId, type: "image/png" }],
      }),
    );
    expect(response.status).toBe(403);
    expect(model).not.toHaveBeenCalled();
  });
  it("does not execute a model-requested host shell command", async () => {
    let turn = 0;
    const shell = vi.spyOn(ShellTool.prototype, "execute");
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      if (++turn === 1)
        yield {
          type: "tool_call_start",
          traceId: req.trace.traceId,
          toolCall: {
            id: "shell-call",
            name: "execute_shell",
            arguments: { command: "echo forbidden" },
          },
        };
      else
        yield {
          type: "text_delta",
          traceId: req.trace.traceId,
          textDelta: "Execution is unavailable.",
        };
    });
    const response = await POST(
      request({ messages: [{ role: "user", content: "Run a shell command" }] }),
    );
    const stream = await response.text();
    expect(stream).toContain("not registered");
    expect(shell).not.toHaveBeenCalled();
  });
  it("rejects unauthenticated image requests", async () => {
    expect(
      (await POST(request({ messages: [{ role: "user", content: "Generate an image" }] }, "wrong")))
        .status,
    ).toBe(401);
  });
});

describe("SDXL product-path negative evidence (controlled worker/model)", () => {
  // Gateway-path harness: pin the Langdock-primary off-switch off,
  // as in the first describe (56f8b28 made the primary branch the
  // default; the negative-evidence contract under test — never
  // publish an unverified worker result — lives on the gateway
  // path's media tool and ingest verification).
  beforeEach(() => {
    vi.stubEnv("ORBA_LANGDOCK_PRIMARY_ENABLED", "false");
  });
  it.each([
    "checksum",
    "missing",
    "malformed",
    "undelivered",
    "timeout",
    "invalid-json",
    "http-422",
  ])("does not publish verified success after %s", async (failure) => {
    let turn = 0;
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      if (++turn === 1)
        yield {
          type: "tool_call_start",
          traceId: req.trace.traceId,
          toolCall: {
            id: "negative-image",
            name: "media_image_generate",
            arguments: { prompt: "a red apple", width: 768, height: 768, steps: 40 },
          },
        };
      else
        yield {
          type: "text_delta",
          traceId: req.trace.traceId,
          textDelta: "Generation did not establish a verified artifact.",
        };
    });
    const submittedJobs: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/health"))
          return Response.json({
            worker: "healthy",
            generation_backend: "diffusers",
            models: { image: { model_id: workerModel } },
            capabilities: { image_generation: true },
          });
        if (!String(input).endsWith("/api/generate/image")) throw new Error("Unexpected request");
        const job = JSON.parse(String(init?.body));
        submittedJobs.push(job);
        if (failure === "timeout") throw new DOMException("Worker outcome unknown", "TimeoutError");
        if (failure === "invalid-json") return new Response("not-json", { status: 200 });
        if (failure === "http-422") return new Response("Unsupported settings", { status: 422 });
        const bytes = failure === "malformed" ? Buffer.from("not-a-png") : png;
        if (failure !== "missing") {
          await mkdir(join(root, "a", "failure"), { recursive: true });
          await writeFile(join(root, "a", "failure", "image.png"), bytes);
        }
        return Response.json({
          status: "COMPLETED",
          delivered: failure !== "undelivered",
          artifact_url: "/api/artifacts/a/failure/image.png",
          sha256: failure === "checksum" ? "0".repeat(64) : hash(bytes),
        });
      }),
    );
    const response = await POST(
      request({ messages: [{ role: "user", content: "Generate an image of a red apple" }] }),
    );
    const stream = await response.text();
    expect(response.status).toBe(200);
    expect(submittedJobs).toHaveLength(1);
    expect(submittedJobs[0]).toMatchObject({ workspace: "a", steps: 40, model: workerModel });
    expect(stream).toContain('"success":false');
    expect(stream).not.toContain('"verified":true');
  });
  it("ignores forged provider credentials without poisoning the next request", async () => {
    const seen: unknown[] = [];
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      seen.push(req.trace.githubToken);
      yield {
        type: "text_delta",
        traceId: req.trace.traceId,
        textDelta: "No provider action requested.",
      };
    });
    const forged = request({
      messages: [{ role: "user", content: "Hello" }],
      trace: { githubToken: "forged-secret" },
    });
    forged.headers.set("x-github-token", "forged-header");
    await (await POST(forged)).text();
    await (
      await POST(request({ messages: [{ role: "user", content: "Hello" }] }, "caller-b"))
    ).text();
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    expect(seen).toEqual([undefined, undefined]);
  });
  it("rejects a tenant-root symlink before held image hydration", async () => {
    await mkdir(join(root, "b", "job"), { recursive: true });
    await writeFile(join(root, "b", "job", "private.png"), png);
    await symlink(join(root, "b"), join(root, "a"));
    const model = vi.spyOn(ModelGateway.prototype, "streamChat");
    const artifactId = Buffer.from(JSON.stringify({ w: "a", b: "job", p: "private.png" })).toString(
      "base64url",
    );
    const response = await POST(
      request({
        messages: [{ role: "user", content: "Describe image" }],
        attachments: [{ artifactId, type: "image/png" }],
      }),
    );
    expect(response.status).toBe(400);
    expect(model).not.toHaveBeenCalled();
  });
});

describe("normal SDXL chat, real ingest and opt-in durable outcome capture", () => {
  it("persists verified image records across reopen and enforces same-tenant owner ACL", async () => {
    // Gateway-path durable outcome capture: openImageJournal /
    // persistVerifiedImageOutcome are wired on the orchestrator
    // path, so pin the Langdock-primary off-switch off for this
    // test (see the first describe). The sibling 503 test below is
    // deliberately NOT pinned: see WS19-G4678-REMEDIATION.md.
    vi.stubEnv("ORBA_LANGDOCK_PRIMARY_ENABLED", "false");
    const dbFile = join(root, "projects.sqlite");
    const scope = { tenantId: "a", userId: "alice" };
    SqliteProjectStore.createIsolated(dbFile, { scope, authorize: () => true }).close();
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", dbFile);
    vi.stubEnv("ORBA_TENANT_ID", "a");
    vi.stubEnv("ORBA_INTERNAL_INGEST_TOKEN", "synthetic-worker-ingest-secret-long-enough");
    let turn = 0;
    let delivered: { url: string; bundle: string; name: string } | undefined;
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* (req) {
      if (++turn === 1)
        yield {
          type: "tool_call_start",
          traceId: req.trace.traceId,
          toolCall: {
            id: "durable-image-call",
            name: "media_image_generate",
            arguments: { prompt: "a red apple", width: 512, height: 512 },
          },
        };
      else
        yield {
          type: "text_delta",
          traceId: req.trace.traceId,
          textDelta: "Verified image attached.",
        };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/health"))
          return Response.json({
            worker: "healthy",
            generation_backend: "diffusers",
            models: { image: { model_id: workerModel } },
            capabilities: { image_generation: true },
          });
        if (!String(input).endsWith("/api/generate/image"))
          throw new Error("Unexpected network call");
        const job = JSON.parse(String(init?.body));
        expect(job.model).toBe(workerModel);
        expect(job.steps).toBe(50);
        const form = new FormData();
        form.append("workspace", job.workspace);
        form.append("bundle", "durable-image");
        form.append("file", new File([new Uint8Array(png)], "image.png"));
        const response = await ingest(
          new Request("https://orbaagent.dev/api/internal/media/ingest", {
            method: "POST",
            headers: { authorization: "Bearer synthetic-worker-ingest-secret-long-enough" },
            body: form,
          }),
        );
        expect(response.status).toBe(201);
        delivered = await response.json();
        return Response.json({
          status: "COMPLETED",
          delivered: true,
          artifact_url: delivered!.url,
          sha256: hash(png),
          model: job.model,
        });
      }),
    );
    const response = await POST(
      request({ messages: [{ role: "user", content: "Generate an image of an apple" }] }),
    );
    const stream = await response.text();
    expect(stream).not.toContain('"type":"error"');
    const events = stream
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)));
    const result = events.find(
      (e) => e.type === "tool_call_result" && e.toolResult?.name === "media_image_generate",
    )?.toolResult;
    expect(result?.success).toBe(true);
    expect(result.metadata.projectId).toBeTruthy();
    const reopened = SqliteProjectStore.openExisting(dbFile, { scope, authorize: () => true });
    const snapshot = (await reopened.load(scope, result.metadata.projectId))!;
    expect(snapshot.find((r) => r.kind === "project")?.status).toBe("completed");
    expect(snapshot.find((r) => r.kind === "artifact")).toMatchObject({
      sha256: hash(png),
      userId: "alice",
      status: "verified",
    });
    reopened.close();
    const projectResponse = await readProject(request({}), {
      params: Promise.resolve({ projectId: result.metadata.projectId }),
    });
    expect(projectResponse.status).toBe(200);
    const projectData = await projectResponse.json();
    expect(projectData.artifacts[0].url).toBe(delivered!.url);
    expect(projectData.artifacts[0].sha256).toBe(hash(png));
    expect(
      projectData.executions.every(
        (e: Record<string, unknown>) => !Object.hasOwn(e, "providerJobId"),
      ),
    ).toBe(true);

    const context = {
      params: Promise.resolve({
        workspace: "a",
        bundle: delivered!.bundle,
        relPath: [delivered!.name],
      }),
    };
    const get = (key: string) =>
      readArtifact(
        new Request(`https://orbaagent.dev${delivered!.url}`, {
          headers: { authorization: `Bearer ${key}` },
        }),
        context,
      );
    expect((await get("caller-a")).status).toBe(200);
    expect((await get("caller-c")).status).toBe(404);
    expect((await get("caller-b")).status).toBe(403);
    await writeFile(join(root, "a", delivered!.bundle, delivered!.name), Buffer.from("tampered"));
    expect((await get("caller-a")).status).toBe(409);
  });
  it("fails before model or worker execution when the opted-in database is unavailable", async () => {
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", join(root, "absent.sqlite"));
    const model = vi.spyOn(ModelGateway.prototype, "streamChat");
    expect(
      (await POST(request({ messages: [{ role: "user", content: "Generate an image" }] }))).status,
    ).toBe(503);
    expect(model).not.toHaveBeenCalled();
  });
});
