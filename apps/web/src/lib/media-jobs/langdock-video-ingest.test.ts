import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prepareLangdockVideo } from "./langdock-video";
import {
  downloadPublicHttps,
  ingestLangdockVideo,
  probeLangdockMp4,
} from "./langdock-video-ingest";

const execFileAsync = promisify(execFile);
const owner = { tenantId: "tenant-a", userId: "owner" };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

// A genuine tiny MP4 with picture and audio streams, rendered by ffmpeg, so
// the real ffprobe inspection runs. Tests depending on it skip where ffmpeg
// or ffprobe is not installed.
let realMp4: { file: string; bytes: Buffer } | undefined;
beforeAll(async () => {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-probe-"));
  try {
    const file = join(directory, "clip.mp4");
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=16",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440",
      "-t",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
      file,
    ]);
    realMp4 = { file, bytes: readFileSync(file) };
  } catch {
    realMp4 = undefined;
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("probeLangdockMp4", () => {
  it("reports container, dimensions, duration and audio for a real MP4", async (ctx) => {
    if (!realMp4) return ctx.skip();
    const facts = await probeLangdockMp4(realMp4.file);
    expect(facts.formatNames).toContain("mp4");
    expect(facts).toMatchObject({ width: 320, height: 240, hasAudio: true });
    expect(facts.duration).toBeGreaterThan(0.9);
    expect(facts.duration).toBeLessThan(1.2);
  });
});

describe("downloadPublicHttps destination hygiene", () => {
  it("rejects non-HTTPS and private destinations before any connection", async () => {
    await expect(downloadPublicHttps("http://cdn.example.test/v.mp4", 1024)).rejects.toMatchObject({
      code: "ENDPOINT_NOT_APPROVED",
    });
    await expect(downloadPublicHttps("https://127.0.0.1/v.mp4", 1024)).rejects.toMatchObject({
      code: "PRIVATE_DESTINATION_BLOCKED",
    });
    await expect(downloadPublicHttps("https://192.168.1.10/v.mp4", 1024)).rejects.toMatchObject({
      code: "PRIVATE_DESTINATION_BLOCKED",
    });
  });
});

describe("ingestLangdockVideo verification gates", () => {
  function setup() {
    const directory = mkdtempSync(join(tmpdir(), "orba-langdock-ingest-"));
    vi.stubEnv("ORBA_UPLOAD_DIR", join(directory, "uploads"));
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
    const projectDb = join(directory, "projects.sqlite");
    SqliteProjectStore.createIsolated(projectDb, { scope: owner, authorize: () => true }).close();
    vi.stubEnv("ORBA_PROJECT_DB_FILE", projectDb);
    const store = MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance: "test" });
    const job = prepareLangdockVideo(store, {
      ...owner,
      traceId: "video-pilot",
      toolCallId: "ingest-call",
      arguments: { prompt: "Vertical video" },
    });
    return { directory, store, job };
  }

  it("rejects bytes that are not an MP4", async () => {
    const { directory, store, job } = setup();
    try {
      await expect(
        ingestLangdockVideo(owner, job, "video-1", "https://cdn.example.test/v.mp4", {
          download: async () => png,
        }),
      ).rejects.toThrow("not an MP4");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a render without an audio stream", async (ctx) => {
    if (!realMp4) return ctx.skip();
    const { directory, store, job } = setup();
    try {
      await expect(
        ingestLangdockVideo(owner, job, "video-1", "https://cdn.example.test/v.mp4", {
          download: async () => realMp4?.bytes ?? png,
          probe: async () => ({
            formatNames: ["mp4"],
            width: 1080,
            height: 1920,
            duration: 30,
            hasAudio: false,
          }),
        }),
      ).rejects.toThrow("no audio stream");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a non-HTTPS provider URL", async () => {
    const { directory, store, job } = setup();
    try {
      await expect(
        ingestLangdockVideo(owner, job, "video-1", "http://cdn.example.test/v.mp4", {
          download: async () => png,
        }),
      ).rejects.toThrow("unusable video URL");
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
