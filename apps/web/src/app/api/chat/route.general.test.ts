import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetMediaJobStores } from "@/lib/media-jobs/store";
import type { MediaJobScope } from "@orbaagent/agent-runtime/durable-media-jobs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

// The route imports the general module lazily; substitute it so the route
// wiring is exercised without any provider transport. The module's own
// behaviour is covered by langdock-video-general.test.ts.
const general = vi.hoisted(() => ({
  enabledTenants: new Set<string>(),
  unusableReference: false,
  submitCalls: [] as Array<{ scope: MediaJobScope; submission: unknown }>,
}));
vi.mock("@/lib/media-jobs/langdock-video-general", () => ({
  langdockGeneralEnabledForTenant: (tenantId: string) => general.enabledTenants.has(tenantId),
  parseVideoRequest: (text: string, referenceImageUrl?: string) => ({
    prompt: text,
    durationSeconds: 30,
    aspectRatio: "9:16",
    narration: true,
    music: true,
    subtitles: true,
    ...(referenceImageUrl ? { referenceImageUrl } : {}),
  }),
  referenceImageFromAttachments: () =>
    general.unusableReference ? { unusable: true } : {},
  submitGeneralVideo: async (_store: unknown, scope: MediaJobScope, submission: unknown) => {
    general.submitCalls.push({ scope, submission });
    return "Video Studio accepted the render. (mock)";
  },
}));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-general-"));
  general.enabledTenants = new Set(["a"]);
  general.unusableReference = false;
  general.submitCalls = [];
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("caller-a")]: { tenantId: "a", userId: "alice" },
      [hash("caller-b")]: { tenantId: "b", userId: "bob" },
    }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_MEDIA_JOBS_DB_FILE", join(root, "media-jobs.sqlite"));
  vi.stubEnv("ORBA_LANGDOCK_VIDEO_PILOT", "general");
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const chat = (content: string, key = "caller-a", extra: Record<string, unknown> = {}) =>
  POST(
    new Request("https://orbaagent.dev/api/chat", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content }],
        trace: { conversationId: "conv-general", traceId: "req-general" },
        ...extra,
      }),
    }),
  );

describe("chat general-mode Langdock video requests", () => {
  it("submits a natural request for an authenticated user in an enabled tenant", async () => {
    const response = await chat("Create a 30 second vertical video for my bakery");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Video Studio accepted the render. (mock)");
    expect(general.submitCalls).toHaveLength(1);
    expect(general.submitCalls[0].scope).toEqual({ tenantId: "a", userId: "alice" });
    expect(general.submitCalls[0].submission).toMatchObject({
      conversationId: "conv-general",
      params: { prompt: "Create a 30 second vertical video for my bakery", aspectRatio: "9:16" },
    });
  });

  it("refuses a tenant that is not enabled, without submitting", async () => {
    const response = await chat("Create a video for my shop", "caller-b");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Video generation is not enabled for this workspace.");
    expect(general.submitCalls).toHaveLength(0);
  });

  it("refuses in read-only mode, without submitting", async () => {
    const response = await chat("Create a video for my bakery", "caller-a", {
      approvalMode: "read-only",
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("read-only mode");
    expect(general.submitCalls).toHaveLength(0);
  });

  it("fails visibly when an attachment cannot be conveyed as a reference image", async () => {
    general.unusableReference = true;
    const response = await chat("Create a video using this file");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("could not be used as a reference image");
    expect(general.submitCalls).toHaveLength(0);
  });

  it("leaves the single-render acceptance mode untouched", async () => {
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_PILOT", "single-render");
    const response = await chat("Create a 30 second vertical video for my bakery");
    // Not the private-workspace owner, so general mode must not engage and
    // the request falls to the existing no-provider refusal.
    expect(response.status).toBe(409);
    expect(general.submitCalls).toHaveLength(0);
  });
});
