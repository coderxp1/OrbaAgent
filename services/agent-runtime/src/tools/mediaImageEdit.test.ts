import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaImageGenerateTool, resolveSourceImage } from "./mediaImageGenerate.js";

/**
 * Contract of media_image_generate v2 against the Orba GPU media worker:
 * generate / edit / upscale4k, version continuation (source_version_id),
 * source images read from the tenant's own upload dir, and lineage passthrough.
 */
const ENV_KEYS = [
  "MEDIA_WORKER_URL",
  "MEDIA_WORKER_TOKEN",
  "MEDIA_WORKER_ENABLED",
  "ORBA_UPLOAD_DIR",
];
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;
let root: string;

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    Reflect.deleteProperty(process.env, key);
  }
  root = await mkdtemp(join(tmpdir(), "orba-image-edit-"));
  process.env.ORBA_UPLOAD_DIR = root;
  process.env.MEDIA_WORKER_ENABLED = "true";
  process.env.MEDIA_WORKER_URL = "http://127.0.0.1:8300";
  process.env.MEDIA_WORKER_TOKEN = "test-token";
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await rm(root, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = savedEnv[key];
  }
});

async function deliveredPng(workspace: string, bundle: string, filename: string) {
  const dir = join(root, workspace, bundle);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, filename), PNG_1PX);
  return {
    artifact_url: `/api/artifacts/${workspace}/${bundle}/${filename}`,
    sha256: createHash("sha256").update(PNG_1PX).digest("hex"),
    delivered: true,
  };
}

const health = {
  worker: "healthy",
  status: "ok",
  capabilities: { image_generation: true, video_generation: true, image_edit: true },
  generation_backend: "comfyui",
  unavailable_reason: null,
};

/** Records every generate payload and answers from a queue of bodies. */
function mockWorker(bodies: unknown[]) {
  const payloads: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/health")) return new Response(JSON.stringify(health), { status: 200 });
    payloads.push(JSON.parse(String(init?.body ?? "{}")));
    const body = bodies.shift() ?? { status: "FAILED" };
    const status = (body as { __status?: number }).__status ?? 200;
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return payloads;
}

const ctx = { tenantId: "default-tenant" } as never;

describe("media_image_generate v2: edit / upscale / lineage", () => {
  it("forwards an edit on an earlier version and returns the lineage", async () => {
    const delivered = await deliveredPng("default-tenant", "img_2", "v2.png");
    const payloads = mockWorker([
      {
        jobId: "img_2",
        status: "COMPLETED",
        ...delivered,
        mode: "edit",
        orba_version_id: "v2id",
        parent_version_id: "v1id",
        orba_version_no: 2,
        lineage: [
          { version_id: "v1id", version_no: 1, operation: "generate", prompt: "a lighthouse" },
          { version_id: "v2id", version_no: 2, operation: "edit", prompt: "make it night" },
        ],
      },
    ]);
    const result = await new MediaImageGenerateTool().execute(
      { prompt: "make it night", source_version_id: "v1id" },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(payloads[0]).toMatchObject({
      mode: "edit",
      source_version_id: "v1id",
      prompt: "make it night",
      workspace: "default-tenant",
    });
    const out = JSON.parse(result.output);
    expect(out.orbaVersionId).toBe("v2id");
    expect(out.parentVersionId).toBe("v1id");
    expect(out.versionNo).toBe(2);
    expect(out.lineage).toHaveLength(2);
    expect(out.markdown).toContain("Edited image v2");
    expect(out.hint).toContain("source_version_id=v2id");
  });

  it("reads a workspace artifact for image_url and sends it as image_data (never a public URL)", async () => {
    await deliveredPng("default-tenant", "upload_1", "photo.png");
    const delivered = await deliveredPng("default-tenant", "img_3", "edited.png");
    const payloads = mockWorker([
      {
        status: "COMPLETED",
        ...delivered,
        mode: "edit",
        orba_version_id: "v9",
        orba_version_no: 2,
      },
    ]);
    const result = await new MediaImageGenerateTool().execute(
      { prompt: "add a boat", image_url: "/api/artifacts/default-tenant/upload_1/photo.png" },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(payloads[0].mode).toBe("edit");
    expect(payloads[0].image_data).toBe(PNG_1PX.toString("base64"));
    expect(payloads[0].image_url).toBeUndefined();
  });

  it("refuses an artifact that belongs to another workspace", async () => {
    await deliveredPng("other-tenant", "upload_1", "photo.png");
    mockWorker([]);
    const result = await new MediaImageGenerateTool().execute(
      { prompt: "add a boat", image_url: "/api/artifacts/other-tenant/upload_1/photo.png" },
      ctx,
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("another workspace");
    await expect(
      resolveSourceImage("/api/artifacts/other-tenant/upload_1/photo.png", "default-tenant"),
    ).rejects.toThrow(/another workspace/);
  });

  it("requires a source for edit and upscale4k", async () => {
    mockWorker([]);
    const edit = await new MediaImageGenerateTool().execute(
      { prompt: "brighter", mode: "edit" },
      ctx,
    );
    expect(edit.success).toBe(false);
    expect(edit.error).toContain("source_version_id");
    const up = await new MediaImageGenerateTool().execute({ prompt: "", mode: "upscale4k" }, ctx);
    expect(up.success).toBe(false);
  });

  it("runs a real 4K upscale after a generation whose prompt asks for 4K", async () => {
    const gen = await deliveredPng("default-tenant", "img_a", "native.png");
    const up = await deliveredPng("default-tenant", "img_b", "4k.png");
    const payloads = mockWorker([
      { status: "COMPLETED", ...gen, mode: "generate", orba_version_id: "vA", orba_version_no: 1 },
      {
        status: "COMPLETED",
        ...up,
        mode: "upscale4k",
        rendition: "upscaled_4k",
        orba_version_id: "vA",
        orba_version_no: 1,
        width: 3840,
        height: 3840,
      },
    ]);
    const result = await new MediaImageGenerateTool().execute(
      { prompt: "a mountain lake in 4K" },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toMatchObject({ mode: "upscale4k", source_version_id: "vA" });
    const out = JSON.parse(result.output);
    expect(out.mode).toBe("upscale4k");
    expect(out.artifactUrl).toBe(up.artifact_url);
  });

  it("surfaces BUSY after the bounded retries instead of claiming success", async () => {
    mockWorker([
      { __status: 503, detail: { status: "BUSY" } },
      { __status: 503, detail: { status: "BUSY" } },
      { __status: 503, detail: { status: "BUSY" } },
    ]);
    const result = await new MediaImageGenerateTool().execute({ prompt: "a red fox" }, ctx);
    expect(result.success).toBe(false);
    expect(result.metadata).toMatchObject({ status: "BUSY" });
  }, 20_000);
});
