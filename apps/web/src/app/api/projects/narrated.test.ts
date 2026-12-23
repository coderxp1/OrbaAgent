import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { FakeInstallation, KEY } from "@orbaagent/agent-runtime/durable-testing";
import {
  FakeOrbaVoice,
  PROFILE_A,
  PROFILE_B,
  VOICE_KEY,
  pcmWav,
} from "@orbaagent/agent-runtime/durable-voice-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { GET as artifactGet } from "../artifacts/[workspace]/[bundle]/[...relPath]/route";
import { POST as approve } from "./[projectId]/approvals/[approvalId]/route";
import { GET as detail } from "./[projectId]/route";
import { POST as sync } from "./[projectId]/sync/route";
import { POST as createNarrated } from "./narrated/route";

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const owner = { tenantId: "tenant-a", userId: "alice" };
let root: string;
let mpt: FakeInstallation;
let voice: FakeOrbaVoice;
let fakeDir: string;
const json = (url: string, key: string, body: unknown) =>
  new Request(`https://orbaagent.dev${url}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const get = (url: string, key: string) =>
  new Request(`https://orbaagent.dev${url}`, { headers: { authorization: `Bearer ${key}` } });
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });

/** ftyp + moov/mvhd(v0) only: enough for the duration probe, deterministic for tests. */
function probeOnlyMp4(seconds: number, timescale = 1000): Buffer {
  const ftyp = Buffer.concat([
    Buffer.from([0, 0, 0, 16]),
    Buffer.from("ftypisom", "latin1"),
    Buffer.alloc(4),
  ]);
  const body = Buffer.alloc(100);
  body.writeUInt32BE(timescale, 12);
  body.writeUInt32BE(Math.round(seconds * timescale), 16);
  const mvhd = Buffer.concat([Buffer.from([0, 0, 0, 108]), Buffer.from("mvhd", "latin1"), body]);
  const moov = Buffer.concat([Buffer.from([0, 0, 0, 116]), Buffer.from("moov", "latin1"), mvhd]);
  return Buffer.concat([ftyp, moov]);
}
// Two fake lines (0.4 s, 0.5 s) + one 300 ms pause + 0.6 s default tail.
const EXPECTED = 1.8;
const ffmpegCalls = async () =>
  (await readFile(join(fakeDir, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);

beforeEach(async () => {
  mpt = new FakeInstallation();
  voice = new FakeOrbaVoice();
  await Promise.all([mpt.start(), voice.start()]);
  root = await mkdtemp(join(tmpdir(), "orba-narrated-api-"));
  const file = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(file, { scope: owner, authorize: () => true }).close();
  const rights = join(root, "rights");
  await mkdir(join(rights, "footage"), { recursive: true });
  await mkdir(join(rights, "narration"), { recursive: true });
  await mkdir(join(rights, "fonts"), { recursive: true });
  const footage = Buffer.from("owned synthetic footage");
  const music = pcmWav(2, 220);
  const font = Buffer.from("not really a font");
  await writeFile(join(rights, "footage", "synthetic-01.mp4"), footage);
  await writeFile(join(rights, "narration", "owned.wav"), music);
  await writeFile(join(rights, "fonts", "Font.ttf"), font);
  await writeFile(
    join(rights, "RIGHTS.json"),
    JSON.stringify({
      version: 1,
      footage: [
        {
          file: "synthetic-01.mp4",
          sha256: hash(footage),
          license: "owned-synthetic",
          source: "test",
          rightsHolder: "Orba",
        },
      ],
      narration: [
        { voiceName: "no-voice", provider: "moneyprinterturbo-builtin", rights: "silent" },
        { audioFile: "owned.wav", sha256: hash(music), provider: "owner", rights: "owned" },
      ],
      fonts: [
        { fileName: "Font.ttf", license: "OFL-1.1", source: "installed", sha256: hash(font) },
      ],
      voices: [
        {
          voiceId: "billionaire",
          provider: "orba-voice",
          engine: "kokoro",
          presetVoiceId: "am_michael",
          profileId: PROFILE_A,
          license: "Apache-2.0",
          model: "hexgrad/Kokoro-82M",
          modelRevision: "f3ff3571791e",
          rights: "Synthetic preset voice; no real person cloned.",
        },
        {
          voiceId: "maid",
          provider: "orba-voice",
          engine: "kokoro",
          presetVoiceId: "bf_emma",
          profileId: PROFILE_B,
          license: "Apache-2.0",
          model: "hexgrad/Kokoro-82M",
          modelRevision: "f3ff3571791e",
          rights: "Synthetic preset voice; no real person cloned.",
        },
      ],
    }),
  );
  fakeDir = join(root, "fake-ffmpeg");
  await mkdir(fakeDir, { recursive: true });
  await writeFile(join(fakeDir, "out.mp4"), probeOnlyMp4(EXPECTED));
  await writeFile(
    join(fakeDir, "ffmpeg"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${fakeDir}/calls.log"`,
      `if [ -f "${fakeDir}/fail" ]; then exit 1; fi`,
      "for last; do :; done",
      `cp "${fakeDir}/out.mp4" "$last"`,
      "",
    ].join("\n"),
  );
  await chmod(join(fakeDir, "ffmpeg"), 0o700);
  await writeFile(join(root, "voice.key"), `${VOICE_KEY}\n`, { mode: 0o600 });
  await writeFile(join(root, "mpt.key"), `${KEY}\n`, { mode: 0o600 });
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", file);
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv("ORBA_UPLOAD_DIR", join(root, "uploads"));
  vi.stubEnv("ORBA_VOICE_BASE_URL", voice.baseUrl);
  vi.stubEnv("ORBA_VOICE_API_KEY_FILE", join(root, "voice.key"));
  vi.stubEnv("ORBA_MPT_BASE_URL", mpt.baseUrl);
  vi.stubEnv("ORBA_MPT_API_KEY_FILE", join(root, "mpt.key"));
  vi.stubEnv("ORBA_MPT_RIGHTS_ROOT", rights);
  vi.stubEnv("ORBA_FFMPEG_BIN", join(fakeDir, "ffmpeg"));
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("alice")]: owner,
      [hash("bob")]: { tenantId: "tenant-a", userId: "bob" },
      [hash("other")]: { tenantId: "tenant-b", userId: "alice" },
    }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all([mpt.stop(), voice.stop()]);
  await rm(root, { recursive: true, force: true });
});

describe("user-facing narrated video flow over the real HTTP handlers", () => {
  const body = {
    title: "The Billionaire and the Maid - scene 1",
    lines: [
      { speaker: "billionaire", text: "You are late. Again." },
      { speaker: "maid", text: "The traffic, sir. It will not happen a third time." },
    ],
    pauseMs: 300,
    subtitles: true,
    music: true,
  };
  const syncView = async (projectId: string, key = "alice") => {
    const res = await sync(json(`/api/projects/${projectId}/sync`, key, {}), params({ projectId }));
    return { status: res.status, view: await res.json() };
  };

  it("two approvals -> two verified inputs -> composed, owner-only video/mp4; idempotent after", async () => {
    const created = await createNarrated(json("/api/projects/narrated", "alice", body));
    expect(created.status).toBe(201);
    const { projectId, approvals, summary } = await created.json();
    expect(projectId).toMatch(/^narrated-/);
    expect(summary).toMatchObject({
      lineCount: 2,
      subtitles: true,
      backgroundAudioFile: "owned.wav",
    });
    expect(mpt.requests).toHaveLength(0);
    expect(voice.requests).toHaveLength(0);

    const view = await (
      await detail(get(`/api/projects/${projectId}`, "alice"), params({ projectId }))
    ).json();
    expect(view.approvals.map((a: { tool: string; status: string }) => [a.tool, a.status])).toEqual(
      [
        ["orba-voice", "pending"],
        ["moneyprinterturbo", "pending"],
      ],
    );
    expect(view.tasks).toHaveLength(3);

    for (const key of ["bob", "other"]) {
      expect(
        (await detail(get(`/api/projects/${projectId}`, key), params({ projectId }))).status,
      ).toBe(404);
      expect((await syncView(projectId, key)).status).toBe(404);
    }

    // Before any approval: sync is a no-op that reports what it is waiting for.
    let synced = await syncView(projectId);
    expect(synced.status).toBe(200);
    expect(synced.view.compose).toEqual({ outcome: "not_ready", reason: "DIALOGUE_NOT_VERIFIED" });
    expect(synced.view.project.status).toBe("active");
    expect(mpt.requests).toHaveLength(0);
    expect(voice.requests).toHaveLength(0);

    const a1 = await approve(
      json(`/api/projects/${projectId}/approvals/${approvals.voice.id}`, "alice", {
        decision: "approved",
        expectedVersion: approvals.voice.version,
      }),
      params({ projectId, approvalId: approvals.voice.id }),
    );
    expect(a1.status).toBe(200);
    expect((await a1.json()).dispatch.outcome).toBe("submitted");
    synced = await syncView(projectId);
    expect(synced.view.compose).toEqual({ outcome: "not_ready", reason: "VIDEO_NOT_VERIFIED" });
    expect(await ffmpegCalls()).toHaveLength(0);

    const a2 = await approve(
      json(`/api/projects/${projectId}/approvals/${approvals.video.id}`, "alice", {
        decision: "approved",
        expectedVersion: approvals.video.version,
      }),
      params({ projectId, approvalId: approvals.video.id }),
    );
    expect(a2.status).toBe(200);
    expect((await a2.json()).dispatch.outcome).toBe("submitted");
    const posted = JSON.parse(
      mpt.requests.find((r) => r.url === "/api/v1/videos")?.body.toString("utf8") ?? "{}",
    );
    expect(posted).toMatchObject({
      voice_name: "no-voice",
      subtitle_enabled: false,
      bgm_type: "none",
    });

    synced = await syncView(projectId);
    expect(synced.status).toBe(200);
    expect(synced.view.compose.outcome).toBe("composed");
    expect(synced.view.project.status).toBe("completed");
    expect(synced.view.tasks.every((t: { status: string }) => t.status === "completed")).toBe(true);
    const calls = await ffmpegCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("amix=inputs=2");
    expect(calls[0]).toContain("subtitles=filename=");
    const narratedTask = `${projectId}.t3`;
    const video = synced.view.artifacts.find((a: { taskId: string }) => a.taskId === narratedTask);
    expect(video).toMatchObject({ status: "verified" });
    const url: string = video.url;
    expect(url.endsWith("/narrated.mp4")).toBe(true);
    const [, , , workspace, bundle, ...relPath] = url.split("/").map(decodeURIComponent);
    const owned = await artifactGet(get(url, "alice"), params({ workspace, bundle, relPath }));
    expect(owned.status).toBe(200);
    expect(owned.headers.get("content-type")).toContain("video/mp4");
    expect(hash(Buffer.from(await owned.arrayBuffer()))).toBe(video.sha256);
    expect(
      (await artifactGet(get(url, "bob"), params({ workspace, bundle, relPath }))).status,
    ).toBe(404);
    // The SRT sidecar is an input to the render, not a verified artifact: not served.
    expect(
      (
        await artifactGet(
          get(`/api/artifacts/${workspace}/${bundle}/narrated.srt`, "alice"),
          params({ workspace, bundle, relPath: ["narrated.srt"] }),
        )
      ).status,
    ).toBe(404);

    // Idempotent: no new compose, no new provider traffic.
    const before = { mpt: mpt.requests.length, voice: voice.requests.length };
    synced = await syncView(projectId);
    expect(synced.view.compose).toMatchObject({ outcome: "already_done" });
    expect(await ffmpegCalls()).toHaveLength(1);
    expect(
      mpt.requests.filter((r) => r.method === "POST" && r.url === "/api/v1/videos"),
    ).toHaveLength(1);
    expect(voice.requests.length - before.voice).toBeLessThanOrEqual(0);
    expect(mpt.requests.length - before.mpt).toBeLessThanOrEqual(1); // at most one reconcile GET
  });

  it("a failing compose leaves the project active with no video, and is retried on the next check", async () => {
    const { projectId, approvals } = await (
      await createNarrated(json("/api/projects/narrated", "alice", { ...body, music: false }))
    ).json();
    for (const a of [approvals.voice, approvals.video]) {
      const res = await approve(
        json(`/api/projects/${projectId}/approvals/${a.id}`, "alice", {
          decision: "approved",
          expectedVersion: a.version,
        }),
        params({ projectId, approvalId: a.id }),
      );
      expect(res.status).toBe(200);
    }
    await writeFile(join(fakeDir, "fail"), "");
    let synced = await syncView(projectId);
    expect(synced.view.compose).toEqual({
      outcome: "failed",
      errorCode: "COMPOSE_FFMPEG_FAILED",
      attempt: 1,
    });
    expect(synced.view.project.status).toBe("active");
    expect(
      synced.view.artifacts.some((a: { taskId: string }) => a.taskId === `${projectId}.t3`),
    ).toBe(false);
    await rm(join(fakeDir, "fail"));
    synced = await syncView(projectId);
    expect(synced.view.compose.outcome).toBe("composed");
    expect(synced.view.project.status).toBe("completed");
    expect(
      synced.view.executions
        .filter(
          (e: { id: string; operation: string }) =>
            e.id.includes(".t3.e") && e.operation === "execute",
        )
        .map((e: { status: string }) => e.status),
    ).toEqual(["failed", "succeeded"]);
  });

  it("rejects anonymous, malformed and unconfigured requests before touching any provider", async () => {
    expect((await createNarrated(json("/api/projects/narrated", "nobody", body))).status).toBe(401);
    expect(
      (
        await createNarrated(
          json("/api/projects/narrated", "alice", {
            ...body,
            lines: [{ speaker: "narrator", text: "hello" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await createNarrated(
          json("/api/projects/narrated", "alice", { ...body, music: "stolen.mp3" }),
        )
      ).status,
    ).toBe(400);
    vi.stubEnv("ORBA_FFMPEG_BIN", "");
    const off = await createNarrated(json("/api/projects/narrated", "alice", body));
    expect(off.status).toBe(503);
    expect((await off.json()).code).toBe("NARRATED_UNAVAILABLE");
    vi.stubEnv("ORBA_FFMPEG_BIN", join(fakeDir, "missing"));
    const missing = await createNarrated(json("/api/projects/narrated", "alice", body));
    expect(missing.status).toBe(503);
    expect((await missing.json()).code).toBe("NARRATED_MISCONFIGURED");
    vi.stubEnv("ORBA_FFMPEG_BIN", join(fakeDir, "ffmpeg"));
    vi.stubEnv("ORBA_VOICE_BASE_URL", "");
    const noVoice = await createNarrated(json("/api/projects/narrated", "alice", body));
    expect(noVoice.status).toBe(503);
    expect((await noVoice.json()).code).toBe("VOICE_UNAVAILABLE");
    expect(mpt.requests).toHaveLength(0);
    expect(voice.requests).toHaveLength(0);
  });
});
