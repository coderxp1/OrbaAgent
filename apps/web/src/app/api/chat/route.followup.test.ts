import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLangdockVideo } from "@/lib/media-jobs/langdock-video";
import { getMediaJobStore, resetMediaJobStores } from "@/lib/media-jobs/store";
import { ModelGateway } from "@orbaagent/model-gateway";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const alice = { tenantId: "a", userId: "alice" };
const conversationId = "conv-followup";
const artifactUrl = "/api/artifacts/a/langdock-video/video-fu-9.mp4";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-followup-"));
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
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function completedVideoJob() {
  const store = getMediaJobStore()!;
  const job = prepareLangdockVideo(store, {
    ...alice,
    traceId: "trace-followup",
    requestId: "req-followup",
    toolCallId: "fu-route-call",
    conversationId,
    arguments: { prompt: "Vertical video" },
  });
  store.recordLangdockVideoReceipt(alice, job.jobId, "video-fu-9");
  store.complete(job.jobId, {
    artifact: { url: artifactUrl, mediaType: "video/mp4", bytes: 1234, sha256: "c".repeat(64) },
    verified: true,
    retained: true,
    finalized: true,
  });
  return job;
}

const chat = (content: string, key = "caller-a", conversation: string = conversationId) =>
  POST(
    new Request("https://orbaagent.dev/api/chat", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content }],
        trace: { conversationId: conversation, traceId: "req-followup" },
      }),
    }),
  );

describe("chat follow-up questions about a Langdock video job", () => {
  it("answers the owner from the journal without invoking the model", async () => {
    completedVideoJob();
    const streamChat = vi
      .spyOn(ModelGateway.prototype, "streamChat")
      .mockImplementation(async function* () {
        yield { type: "text_delta", traceId: "x", textDelta: "model answer" } as never;
      });
    const response = await chat("Where is my video?");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Your video is ready");
    expect(body).toContain(`[View Generated Video](${artifactUrl})`);
    expect(streamChat).not.toHaveBeenCalled();
  });

  it("does not answer another tenant asking about the same conversation", async () => {
    completedVideoJob();
    vi.spyOn(ModelGateway.prototype, "streamChat").mockImplementation(async function* () {
      yield { type: "text_delta", traceId: "x", textDelta: "Generic model answer." } as never;
    });
    const response = await chat("Where is my video?", "caller-b");
    const body = await response.text();
    expect(body).not.toContain("Your video is ready");
    expect(body).not.toContain(artifactUrl);
  });

  it("does not swallow a creation request in a conversation that owns a job", async () => {
    completedVideoJob();
    const response = await chat("Generate a video of a sunset over the ocean");
    // No pilot mode is configured in this test, so the media gate refuses —
    // what matters is that the follow-up path did not answer it.
    expect(response.status).toBe(409);
    const body = await response.text();
    expect(body).not.toContain("Your video is ready");
  });
});
