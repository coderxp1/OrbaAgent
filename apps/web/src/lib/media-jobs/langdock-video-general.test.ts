import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MediaJob, MediaJobScope } from "@orbaagent/agent-runtime/durable-media-jobs";
import {
  type VideoRequestParams,
  buildGeneralVideoBrief,
  langdockDailyLimitForTenant,
  langdockGeneralEnabledForTenant,
  parseVideoRequest,
  referenceImageFromAttachments,
  submitGeneralVideo,
  videoRequestFingerprint,
} from "./langdock-video-general";

const scope: MediaJobScope = { tenantId: "a", userId: "alice" };
const otherTenant: MediaJobScope = { tenantId: "b", userId: "bob" };

const openStores: MediaJobStore[] = [];
const directories: string[] = [];
function tempStore() {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-general-"));
  directories.push(directory);
  const store = MediaJobStore.open(join(directory, "jobs.sqlite"));
  openStores.push(store);
  return store;
}

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Fake delivery: records the brief and writes the provider receipt. */
function fakeDeliver(briefs: string[]) {
  return async (
    store: MediaJobStore,
    jobScope: MediaJobScope,
    job: MediaJob,
    brief: string,
  ): Promise<string> => {
    briefs.push(brief);
    store.recordLangdockVideoSession(jobScope, job.jobId, `session-${job.jobId}`);
    store.recordLangdockVideoReceipt(jobScope, job.jobId, `video-${job.jobId}`);
    return "submitted";
  };
}

describe("parseVideoRequest", () => {
  it("defaults to a 30s vertical narrated video with music and subtitles", () => {
    expect(parseVideoRequest("Make a video about my bakery")).toMatchObject({
      durationSeconds: 30,
      aspectRatio: "9:16",
      narration: true,
      music: true,
      subtitles: true,
    });
  });

  it("reads an explicit duration beyond the 30s orchestrator cap", () => {
    expect(parseVideoRequest("Make a 45 second video about my bakery").durationSeconds).toBe(45);
    expect(parseVideoRequest("a 90-second tour of the shop").durationSeconds).toBe(90);
  });

  it("maps horizontal requests to 16:9", () => {
    expect(parseVideoRequest("a horizontal video for YouTube").aspectRatio).toBe("16:9");
    expect(parseVideoRequest("a 16:9 video").aspectRatio).toBe("16:9");
    expect(parseVideoRequest("a vertical video").aspectRatio).toBe("9:16");
  });

  it("honours narration and music negations in English and Spanish", () => {
    expect(parseVideoRequest("a video with no narration and no music")).toMatchObject({
      narration: false,
      music: false,
    });
    expect(parseVideoRequest("un vídeo sin narración y sin música")).toMatchObject({
      narration: false,
      music: false,
    });
  });

  it("parses subtitles explicitly and defaults them to the narration choice", () => {
    expect(parseVideoRequest("a video, no subtitles").subtitles).toBe(false);
    expect(parseVideoRequest("a silent video with captions").subtitles).toBe(true);
    expect(parseVideoRequest("a video with no narration").subtitles).toBe(false);
    expect(parseVideoRequest("un vídeo sin subtítulos").subtitles).toBe(false);
  });

  it("extracts a named language", () => {
    expect(parseVideoRequest("a promo video in Spanish").language).toBe("Spanish");
    expect(parseVideoRequest("un vídeo en español").language).toBe("Spanish");
    expect(parseVideoRequest("a video auf Deutsch").language).toBe("German");
    expect(parseVideoRequest("a plain video").language).toBeUndefined();
  });
});

describe("buildGeneralVideoBrief", () => {
  it("builds the parameterized brief for the Video Studio agent", () => {
    const params: VideoRequestParams = {
      prompt: "Promote my bakery's morning croissants",
      durationSeconds: 45,
      aspectRatio: "16:9",
      narration: true,
      music: false,
      subtitles: true,
      language: "Spanish",
      referenceImageUrl: "https://orbaagent.dev/api/artifacts/a/b/photo.png",
    };
    const brief = buildGeneralVideoBrief(params);
    expect(brief).toContain("Submit exactly one render");
    expect(brief).toContain("Video Agent Standard mode");
    expect(brief).toContain("Create a 45-second, 16:9 video, targeting 1920 × 1080.");
    expect(brief).toContain("Use professional narration in Spanish");
    expect(brief).toContain("Do not add background music.");
    expect(brief).toContain("Burn in subtitles in Spanish for all spoken words.");
    expect(brief).toContain(
      "The user supplied a reference image: https://orbaagent.dev/api/artifacts/a/b/photo.png",
    );
    expect(brief).toContain("Upload it with the HeyGen asset upload action first");
    expect(brief).toContain("Creative brief from the user: Promote my bakery's morning croissants");
    expect(brief).toContain("{session_id, video_id}");
  });

  it("omits the reference block when no image is attached", () => {
    const brief = buildGeneralVideoBrief(parseVideoRequest("a simple video"));
    expect(brief).not.toContain("reference image");
    expect(brief).toContain("Create a 30-second, 9:16 video, targeting 1080 × 1920.");
  });
});

describe("videoRequestFingerprint", () => {
  it("is stable for identical parameters and changes with any parameter", () => {
    const base = parseVideoRequest("a video about bread");
    expect(videoRequestFingerprint(base)).toBe(videoRequestFingerprint({ ...base }));
    expect(videoRequestFingerprint({ ...base, subtitles: false })).not.toBe(
      videoRequestFingerprint(base),
    );
    expect(videoRequestFingerprint({ ...base, durationSeconds: 45 })).not.toBe(
      videoRequestFingerprint(base),
    );
  });
});

describe("tenant enablement and daily limits", () => {
  it("enables nobody by default, listed tenants, or everyone with *", () => {
    expect(langdockGeneralEnabledForTenant("a")).toBe(false);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS", "a, c");
    expect(langdockGeneralEnabledForTenant("a")).toBe(true);
    expect(langdockGeneralEnabledForTenant("b")).toBe(false);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS", "*");
    expect(langdockGeneralEnabledForTenant("b")).toBe(true);
  });

  it("has no limit by default and honours the global and per-tenant settings", () => {
    expect(langdockDailyLimitForTenant("a")).toBeUndefined();
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT", "3");
    expect(langdockDailyLimitForTenant("a")).toBe(3);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS", JSON.stringify({ a: 7 }));
    expect(langdockDailyLimitForTenant("a")).toBe(7);
    expect(langdockDailyLimitForTenant("b")).toBe(3);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS", "not json");
    expect(langdockDailyLimitForTenant("a")).toBe(3);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT", "0");
    expect(langdockDailyLimitForTenant("a")).toBe(0);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS", JSON.stringify({ a: 0 }));
    expect(langdockDailyLimitForTenant("a")).toBe(0);
    expect(langdockDailyLimitForTenant("b")).toBe(0);
  });
});

describe("submitGeneralVideo", () => {
  const params = parseVideoRequest("Make a video about my bakery");

  it("submits once, records the job and a submitted audit event", async () => {
    const store = tempStore();
    const briefs: string[] = [];
    const result = await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-1", conversationId: "conv-1", traceId: "trace-1" },
      { deliver: fakeDeliver(briefs) },
    );
    expect(result).toBe("submitted");
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toContain("Make a video about my bakery");
    const jobs = store.findForConversation(scope, "conv-1");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "running", provider: "langdock-heygen" });
    const events = store.listJobEvents(jobs[0].jobId);
    expect(events.map(event => event.eventType)).toEqual(["submitted"]);
    expect(events[0].detail).toMatchObject({
      parameters: { prompt: "Make a video about my bakery", durationSeconds: 30 },
      approval: "per-request",
    });
  });

  it("refuses an identical in-flight request from the same user and conversation", async () => {
    const store = tempStore();
    const briefs: string[] = [];
    const deliver = fakeDeliver(briefs);
    await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-1", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    const second = await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-2", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    expect(second).toContain("already in progress");
    expect(briefs).toHaveLength(1);
    // The same request in another conversation, or from another tenant, is
    // a different submission entirely.
    await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-3", conversationId: "conv-2", traceId: "t" },
      { deliver },
    );
    await submitGeneralVideo(
      store,
      otherTenant,
      { params, requestId: "req-4", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    expect(briefs).toHaveLength(3);
  });

  it("returns the existing job for an identical request completed within the window", async () => {
    const store = tempStore();
    const briefs: string[] = [];
    const deliver = fakeDeliver(briefs);
    await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-1", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    const [job] = store.findForConversation(scope, "conv-1");
    store.complete(job.jobId, {
      artifact: {
        url: "/api/artifacts/a/langdock-video/video-1.mp4",
        sha256: "a".repeat(64),
        bytes: 8_824_287,
        mediaType: "video/mp4",
      },
      verified: true,
      retained: true,
      workerJobId: "video-1",
    });
    const again = await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-2", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    expect(again).toContain("already generated this exact video");
    expect(again).toContain("[View Generated Video](/api/artifacts/a/langdock-video/video-1.mp4)");
    expect(briefs).toHaveLength(1);
    // After the duplicate window the same request renders again.
    const later = await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-3", conversationId: "conv-1", traceId: "t" },
      { deliver, now: () => Date.now() + 11 * 60_000 },
    );
    expect(later).toBe("submitted");
    expect(briefs).toHaveLength(2);
  });

  it("enforces the configured per-tenant daily limit and is unlimited when unset", async () => {
    const store = tempStore();
    const briefs: string[] = [];
    const deliver = fakeDeliver(briefs);
    vi.stubEnv("ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT", "1");
    await submitGeneralVideo(
      store,
      scope,
      { params, requestId: "req-1", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    const refused = await submitGeneralVideo(
      store,
      scope,
      {
        params: parseVideoRequest("A different video about cakes"),
        requestId: "req-2",
        conversationId: "conv-1",
        traceId: "t",
      },
      { deliver },
    );
    expect(refused).toContain("daily video limit");
    expect(briefs).toHaveLength(1);
    // The limit is per tenant: another tenant still submits.
    await submitGeneralVideo(
      store,
      otherTenant,
      { params, requestId: "req-3", conversationId: "conv-1", traceId: "t" },
      { deliver },
    );
    expect(briefs).toHaveLength(2);
    // With the setting removed there is no Orba-side limit.
    vi.unstubAllEnvs();
    await submitGeneralVideo(
      store,
      scope,
      {
        params: parseVideoRequest("Yet another video about bread"),
        requestId: "req-4",
        conversationId: "conv-1",
        traceId: "t",
      },
      { deliver },
    );
    expect(briefs).toHaveLength(3);
  });
});

describe("referenceImageFromAttachments", () => {
  const artifactId = (value: unknown) =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

  it("builds the tenant artifact URL for the first image attachment", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://orba.example");
    expect(
      referenceImageFromAttachments(
        [{ artifactId: artifactId({ w: "a", b: "bundle", p: "photo.png" }), type: "image/png" }],
        "a",
      ),
    ).toEqual({ url: "https://orba.example/api/artifacts/a/bundle/photo.png" });
  });

  it("fails visibly for attachments that cannot be conveyed", () => {
    expect(
      referenceImageFromAttachments(
        [{ artifactId: artifactId({ w: "a", b: "bundle", p: "notes.txt" }), type: "text/plain" }],
        "a",
      ),
    ).toEqual({ unusable: true });
    expect(
      referenceImageFromAttachments(
        [{ artifactId: artifactId({ w: "b", b: "bundle", p: "photo.png" }), type: "image/png" }],
        "a",
      ),
    ).toEqual({ unusable: true });
    expect(referenceImageFromAttachments([], "a")).toEqual({});
    expect(referenceImageFromAttachments(undefined, "a")).toEqual({});
  });
});
