import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MoneyPrinterClient, parseRightsManifest } from "./moneyPrinterProvider.js";
import {
  buildFfmpegArgs,
  mp4DurationSeconds,
  srtFromTimeline,
  validateComposeSpec,
} from "./narratedVideoProvider.js";
import {
  type NarratedWorkflowEnv,
  createNarratedRequest,
  narratedRequestsFromInput,
  syncNarratedProject,
} from "./narratedVideoWorkflow.js";
import { OrbaVoiceClient } from "./orbaVoiceProvider.js";
import { SqliteProjectStore } from "./sqliteStore.js";
import { FakeInstallation, KEY } from "./testing/fakeMoneyPrinter.js";
import { FakeOrbaVoice, PROFILE_A, PROFILE_B, VOICE_KEY, pcmWav } from "./testing/fakeOrbaVoice.js";
import { decideVideoApproval } from "./videoWorkflow.js";
import { decideDialogueApproval } from "./voiceWorkflow.js";

const execFileAsync = promisify(execFile);
const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const alice = { tenantId: "tenant", userId: "alice" };
const bob = { tenantId: "tenant", userId: "bob" };

/** Smallest container the probe accepts: ftyp + moov/mvhd(v0) with the given duration. */
function probeOnlyMp4(seconds: number, timescale = 1000): Buffer {
  const ftyp = Buffer.concat([
    Buffer.from([0, 0, 0, 16]),
    Buffer.from("ftypisom", "latin1"),
    Buffer.alloc(4),
  ]);
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(timescale, 12);
  mvhdBody.writeUInt32BE(Math.round(seconds * timescale), 16);
  const mvhd = Buffer.concat([
    Buffer.from([0, 0, 0, 108]),
    Buffer.from("mvhd", "latin1"),
    mvhdBody,
  ]);
  const moov = Buffer.concat([Buffer.from([0, 0, 0, 116]), Buffer.from("moov", "latin1"), mvhd]);
  return Buffer.concat([ftyp, moov]);
}

const voices = [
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
];

const input = () => ({
  title: "The Billionaire and the Maid [scene 1]",
  lines: [
    { speaker: "billionaire", text: "You are late. Again." },
    { speaker: "maid", text: "The traffic, sir. It will not happen a third time." },
    { speaker: "billionaire", text: "See that it does not." },
  ],
  pauseMs: 200,
  seed: 7,
  subtitles: true,
  music: false,
});

// Fake voice lines: 0.4, 0.5, 0.6 s + two 0.2 s pauses = 1.9 s; default tail 0.6 s => 2.5 s.
const EXPECTED_DURATION = 2.5;

const REAL_FFMPEG =
  process.env.ORBA_FFMPEG_BIN ??
  "/home/orba-ai/moneyprinterturbo/venv/lib/python3.12/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v7.0.2";
const REAL_FONT =
  process.env.ORBA_TEST_FONT_FILE ??
  "/home/orba-ai/orba-phase2/mpt-rights/fonts/BeVietnamPro-Bold.ttf";
const exists = (file: string) =>
  stat(file).then(
    (s) => s.isFile(),
    () => false,
  );
const HAVE_REAL_FFMPEG = await exists(REAL_FFMPEG);

describe("narrated compose primitives", () => {
  it("derives SRT cues from the exact timeline with optional speaker labels and wrapping", () => {
    const timeline = [
      {
        index: 0,
        generationId: "g1",
        lineSha256: "x",
        speaker: "billionaire",
        text: "You are late. Again.",
        startSeconds: 0,
        endSeconds: 1.25,
      },
      {
        index: 1,
        generationId: "g2",
        lineSha256: "y",
        speaker: "maid",
        text: "The traffic, sir. It will not happen a third time, I promise you on my honour.",
        startSeconds: 1.45,
        endSeconds: 4.0,
      },
    ];
    const srt = srtFromTimeline(timeline, { speakerLabels: true });
    expect(srt).toContain("1\n00:00:00,000 --> 00:00:01,250\nBILLIONAIRE: You are late. Again.");
    expect(srt).toContain("00:00:01,450 --> ");
    const plain = srtFromTimeline(timeline, { speakerLabels: false, maxChars: 30 });
    expect(plain).not.toContain("MAID:");
    // the long line is split into several cues that together cover the original span
    const cues = plain.trim().split("\n\n");
    expect(cues.length).toBeGreaterThan(2);
    expect(cues.at(-1)).toContain("--> 00:00:04,000");
  });

  it("probes mvhd duration and rejects anything that is not an MP4 container", () => {
    expect(mp4DurationSeconds(probeOnlyMp4(2.5))).toBeCloseTo(2.5, 3);
    expect(() => mp4DurationSeconds(Buffer.from("RIFF....WAVE"))).toThrow("COMPOSE_OUTPUT_NOT_MP4");
    expect(() => mp4DurationSeconds(probeOnlyMp4(1).subarray(0, 24))).toThrow(
      "COMPOSE_OUTPUT_UNPROBEABLE",
    );
  });

  it("binds the compose spec to manifest assets and sane bounds", () => {
    const manifest = parseRightsManifest(
      JSON.stringify({
        version: 1,
        footage: [],
        narration: [
          { audioFile: "owned.wav", sha256: "a".repeat(64), provider: "owner", rights: "owned" },
        ],
        fonts: [
          { fileName: "Font.ttf", license: "OFL-1.1", source: "installed", sha256: "b".repeat(64) },
        ],
        voices,
      }),
    );
    const spec = validateComposeSpec(
      { subtitles: true, backgroundAudioFile: "owned.wav" },
      manifest,
    );
    expect(spec).toEqual({
      tailSeconds: 0.6,
      subtitles: true,
      speakerLabels: true,
      backgroundAudioFile: "owned.wav",
      musicVolume: 0.15,
      fontFileName: "Font.ttf",
    });
    expect(() => validateComposeSpec({ backgroundAudioFile: "stolen.mp3" }, manifest)).toThrow(
      "BACKGROUND_AUDIO_NOT_RIGHTS_CLEARED",
    );
    expect(() => validateComposeSpec({ tailSeconds: 9 }, manifest)).toThrow("COMPOSE_TAIL_INVALID");
    expect(() => validateComposeSpec({ musicVolume: 0.9 }, manifest)).toThrow(
      "COMPOSE_MUSIC_VOLUME_INVALID",
    );
    const args = buildFfmpegArgs({
      ffmpegBin: "/bin/false",
      videoFile: "/v/bed.mp4",
      dialogueFile: "/v/dialogue.wav",
      srtFile: "/v/a:b.srt",
      fontsDir: "/fonts",
      fontFamily: "Be Vietnam Pro",
      musicFile: "/v/owned.wav",
      musicVolume: 0.15,
      durationSeconds: 2.5,
      destination: "/v/out.mp4",
    });
    const joined = args.join(" ");
    expect(joined).toContain("-stream_loop -1 -t 2.500 -i /v/bed.mp4");
    expect(joined).toContain("subtitles=filename='/v/a\\:b.srt':fontsdir='/fonts'");
    expect(joined).toContain("FontName=Be Vietnam Pro");
    expect(joined).toContain("amix=inputs=2");
    expect(joined).toContain("-t 2.500 -movflags +faststart");
    expect(args.at(-1)).toBe("/v/out.mp4");
    const noMusic = buildFfmpegArgs({
      ffmpegBin: "/bin/false",
      videoFile: "/v/bed.mp4",
      dialogueFile: "/v/dialogue.wav",
      musicVolume: 0.15,
      durationSeconds: 2.5,
      destination: "/v/out.mp4",
    }).join(" ");
    expect(noMusic).not.toContain("amix");
    expect(noMusic).not.toContain("subtitles=");
  });

  it("derives bed + dialogue + compose requests from user text only", () => {
    const manifest = parseRightsManifest(
      JSON.stringify({
        version: 1,
        footage: [
          {
            file: "synthetic-01.mp4",
            sha256: "c".repeat(64),
            license: "owned",
            source: "t",
            rightsHolder: "Orba",
          },
        ],
        narration: [
          { voiceName: "no-voice", provider: "moneyprinterturbo-builtin", rights: "silent" },
          { audioFile: "owned.wav", sha256: "a".repeat(64), provider: "owner", rights: "owned" },
        ],
        fonts: [{ fileName: "Font.ttf", license: "OFL-1.1", source: "installed" }],
        voices,
      }),
    );
    const { dialogue, render, compose } = narratedRequestsFromInput(
      { ...input(), music: true },
      manifest,
    );
    expect(dialogue.lines).toHaveLength(3);
    expect(render.subject).toBe("The Billionaire and the Maid scene 1");
    expect(render.subtitles).toBe(false);
    expect(render.backgroundAudioFile).toBeUndefined();
    expect(render.voiceName).toBe("no-voice");
    expect(render.script).toContain("You are late. Again. The traffic");
    expect(compose.backgroundAudioFile).toBe("owned.wav");
    expect(
      narratedRequestsFromInput(input(), manifest).compose.backgroundAudioFile,
    ).toBeUndefined();
    expect(() => narratedRequestsFromInput({ ...input(), music: 42 }, manifest)).toThrow(
      "INVALID_MUSIC",
    );
    expect(() =>
      narratedRequestsFromInput(
        { ...input(), lines: [{ speaker: "narrator", text: "hi" }] },
        manifest,
      ),
    ).toThrow("SPEAKER_NOT_RIGHTS_CLEARED");
  });
});

describe("narrated workflow (two approvals -> two verified inputs -> local compose -> verified MP4)", () => {
  let mpt: FakeInstallation;
  let voice: FakeOrbaVoice;
  let root: string;
  let env: NarratedWorkflowEnv;
  let fakeDir: string;
  const open = (scope: { tenantId: string; userId: string }, create = false) =>
    (create ? SqliteProjectStore.createIsolated : SqliteProjectStore.openExisting)(
      join(root, "store.sqlite"),
      { scope, authorize: () => true },
    );
  const ffmpegCalls = async () =>
    (await readFile(join(fakeDir, "calls.log"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean);

  beforeEach(async () => {
    mpt = new FakeInstallation();
    voice = new FakeOrbaVoice();
    await Promise.all([mpt.start(), voice.start()]);
    root = await mkdtemp(join(tmpdir(), "narrated-wf-"));
    const rightsRoot = join(root, "rights");
    const fontsDir = join(rightsRoot, "fonts");
    await mkdir(join(rightsRoot, "footage"), { recursive: true });
    await mkdir(join(rightsRoot, "narration"), { recursive: true });
    await mkdir(fontsDir, { recursive: true });
    const footageBytes = Buffer.from("owned synthetic footage");
    const musicBytes = pcmWav(3, 220);
    const fontBytes = (await exists(REAL_FONT))
      ? await readFile(REAL_FONT)
      : Buffer.from("not a font");
    await writeFile(join(rightsRoot, "footage", "synthetic-01.mp4"), footageBytes);
    await writeFile(join(rightsRoot, "narration", "owned.wav"), musicBytes);
    await writeFile(join(fontsDir, "Font.ttf"), fontBytes);
    const manifest = parseRightsManifest(
      JSON.stringify({
        version: 1,
        footage: [
          {
            file: "synthetic-01.mp4",
            sha256: hash(footageBytes),
            license: "owned-synthetic",
            source: "test",
            rightsHolder: "Orba",
          },
        ],
        narration: [
          { voiceName: "no-voice", provider: "moneyprinterturbo-builtin", rights: "silent" },
          { audioFile: "owned.wav", sha256: hash(musicBytes), provider: "owner", rights: "owned" },
        ],
        fonts: [
          {
            fileName: "Font.ttf",
            license: "OFL-1.1",
            source: "installed",
            sha256: hash(fontBytes),
          },
        ],
        voices,
      }),
    );
    // Fake ffmpeg: logs the call and copies a prepared container to the destination (last arg).
    fakeDir = join(root, "fake-ffmpeg");
    await mkdir(fakeDir, { recursive: true });
    await writeFile(join(fakeDir, "out.mp4"), probeOnlyMp4(EXPECTED_DURATION));
    const script = [
      "#!/bin/sh",
      `echo "$*" >> "${fakeDir}/calls.log"`,
      `if [ -f "${fakeDir}/fail" ]; then echo "fake failure" >&2; exit 1; fi`,
      "for last; do :; done",
      `cp "${fakeDir}/out.mp4" "$last"`,
    ].join("\n");
    await writeFile(join(fakeDir, "ffmpeg"), `${script}\n`);
    await chmod(join(fakeDir, "ffmpeg"), 0o700);
    const uploadRoot = join(root, "uploads");
    env = {
      voice: {
        client: new OrbaVoiceClient({ baseUrl: voice.baseUrl, apiKey: VOICE_KEY, timeoutMs: 3000 }),
        manifest,
        uploadRoot,
        requestRoot: join(root, "voice-requests"),
        workerId: "web",
        pollMs: 1,
        maxWaitMs: 2000,
      },
      video: {
        client: new MoneyPrinterClient({ baseUrl: mpt.baseUrl, apiKey: KEY, timeoutMs: 3000 }),
        manifest,
        rightsRoot,
        uploadRoot,
        requestRoot: join(root, "video-requests"),
        workerId: "web",
      },
      compose: {
        manifest,
        rightsRoot,
        uploadRoot,
        ffmpegBin: join(fakeDir, "ffmpeg"),
        fontsDir,
        timeoutMs: 20000,
      },
    };
  });
  afterEach(async () => {
    await Promise.all([mpt.stop(), voice.stop()]);
    await rm(root, { recursive: true, force: true });
  });

  const approveBoth = async (
    store: SqliteProjectStore,
    created: Awaited<ReturnType<typeof createNarratedRequest>>,
  ) => {
    const v = await decideDialogueApproval(
      store,
      alice,
      env.voice,
      created.projectId,
      created.approvals.voice.id,
      created.approvals.voice.version,
      "approved",
    );
    expect(v.decision).toBe("approved");
    const m = await decideVideoApproval(
      store,
      alice,
      env.video,
      created.projectId,
      created.approvals.video.id,
      created.approvals.video.version,
      "approved",
    );
    expect(m.decision).toBe("approved");
  };

  it("composes only after both legs are independently approved and verified; result is owner-only and idempotent", async () => {
    const store = open(alice, true);
    try {
      const created = await createNarratedRequest(store, alice, env, input());
      expect(created.projectId).toMatch(/^narrated-/);
      expect(created.summary).toMatchObject({
        lineCount: 3,
        speakers: ["billionaire", "maid"],
        subtitles: true,
      });
      expect(mpt.requests).toHaveLength(0);
      expect(voice.requests).toHaveLength(0);
      for (const dir of [env.voice.requestRoot, env.video.requestRoot]) {
        const file = join(dir, "tenant", `${created.projectId}.json`);
        expect((await stat(file)).mode & 0o077).toBe(0);
        const parsed = JSON.parse(await readFile(file, "utf8"));
        expect(Object.keys(parsed.requests).sort()).toEqual(["moneyprinterturbo", "orba-voice"]);
        expect(parsed.compose.subtitles).toBe(true);
      }

      // Isolation: another user in the tenant sees nothing and cannot sync.
      const other = open(bob);
      try {
        expect(await other.load(bob, created.projectId)).toBeNull();
        await expect(syncNarratedProject(other, bob, env, created.projectId)).rejects.toThrow(
          "NOT_FOUND",
        );
      } finally {
        other.close();
      }

      // Nothing approved: no provider traffic, compose not ready, project stays active.
      let sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.jobs).toEqual([]);
      expect(sync.compose).toEqual({ outcome: "not_ready", reason: "DIALOGUE_NOT_VERIFIED" });
      expect(sync.projectStatus).toBe("active");
      expect(mpt.requests).toHaveLength(0);
      expect(voice.requests).toHaveLength(0);

      // Voice approved alone: dialogue verified, still no compose (video pending).
      const v = await decideDialogueApproval(
        store,
        alice,
        env.voice,
        created.projectId,
        created.approvals.voice.id,
        1,
        "approved",
      );
      expect(v.decision).toBe("approved");
      sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose).toEqual({ outcome: "not_ready", reason: "VIDEO_NOT_VERIFIED" });
      expect(mpt.requests).toHaveLength(0);
      expect(await ffmpegCalls()).toHaveLength(0);

      // Video approved: fake installation finishes immediately (state 1), compose runs once.
      const m = await decideVideoApproval(
        store,
        alice,
        env.video,
        created.projectId,
        created.approvals.video.id,
        1,
        "approved",
      );
      expect(m.decision).toBe("approved");
      const payload = JSON.parse(
        mpt.requests.find((r) => r.url === "/api/v1/videos")?.body.toString("utf8") ?? "{}",
      );
      expect(payload).toMatchObject({
        voice_name: "no-voice",
        subtitle_enabled: false,
        bgm_type: "none",
      });
      expect(payload.video_subject).toContain("The Billionaire and the Maid scene 1 [orba:");

      sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose.outcome).toBe("composed");
      if (sync.compose.outcome !== "composed") throw new Error("unreachable");
      expect(sync.compose.verified).toBe(true);
      expect(sync.compose.durationSeconds).toBeCloseTo(EXPECTED_DURATION, 2);
      expect(sync.projectStatus).toBe("completed");
      const calls = await ffmpegCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("-t 2.500");
      expect(calls[0]).toContain("subtitles=");
      expect(calls[0]).not.toContain("amix");

      const records = (await store.load(alice, created.projectId)) ?? [];
      const narrated = records.find(
        (r) => r.kind === "artifact" && r.taskId === created.tasks.narrated,
      );
      expect(narrated?.kind).toBe("artifact");
      if (narrated?.kind !== "artifact") throw new Error("unreachable");
      expect(narrated.status).toBe("verified");
      expect(narrated.mediaType).toBe("video/mp4");
      expect(narrated.locator?.relativePath).toBe("narrated.mp4");
      const file = join(
        env.compose.uploadRoot,
        "tenant",
        narrated.locator?.bundle ?? "",
        "narrated.mp4",
      );
      const bytes = await readFile(file);
      expect(hash(bytes)).toBe(narrated.sha256);
      expect(await readFile(join(file, "..", "narrated.srt"), "utf8")).toContain(
        "BILLIONAIRE: You are late. Again.",
      );
      const execution = records.find(
        (r) => r.kind === "execution" && r.id === `${created.tasks.narrated}.e1`,
      );
      expect(execution?.kind === "execution" && execution.status).toBe("succeeded");
      expect(execution?.kind === "execution" && execution.providerJobId).toMatch(
        /^compose-[0-9a-f]{64}$/,
      );
      expect(records.filter((r) => r.kind === "task").every((t) => t.status === "completed")).toBe(
        true,
      );

      // Re-sync: nothing is re-run, nothing is resubmitted.
      const again = await syncNarratedProject(store, alice, env, created.projectId);
      expect(again.compose).toEqual({ outcome: "already_done", artifactId: narrated.id });
      expect(again.projectStatus).toBe("completed");
      expect(await ffmpegCalls()).toHaveLength(1);
      expect(
        mpt.requests.filter((r) => r.method === "POST" && r.url === "/api/v1/videos"),
      ).toHaveLength(1);
      expect(
        voice.requests.filter((r) => r.method === "POST" && r.path === "/generate"),
      ).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("a failing compose never yields a completed project; retries are bounded and leave no artifact", async () => {
    const store = open(alice, true);
    try {
      const created = await createNarratedRequest(store, alice, env, input());
      await approveBoth(store, created);
      await writeFile(join(fakeDir, "fail"), "");
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const sync = await syncNarratedProject(store, alice, env, created.projectId);
        expect(sync.compose).toEqual({
          outcome: "failed",
          errorCode: "COMPOSE_FFMPEG_FAILED",
          attempt,
        });
        expect(sync.projectStatus).toBe("active");
      }
      const exhausted = await syncNarratedProject(store, alice, env, created.projectId);
      expect(exhausted.compose).toEqual({
        outcome: "exhausted",
        errorCode: "COMPOSE_FFMPEG_FAILED",
      });
      expect(exhausted.projectStatus).toBe("active");
      expect(await ffmpegCalls()).toHaveLength(3);
      const records = (await store.load(alice, created.projectId)) ?? [];
      const executions = records.filter(
        (r) => r.kind === "execution" && r.taskId === created.tasks.narrated,
      );
      expect(executions.map((e) => e.status)).toEqual(["failed", "failed", "failed"]);
      expect(
        records.some((r) => r.kind === "artifact" && r.taskId === created.tasks.narrated),
      ).toBe(false);
      expect(records.find((r) => r.id === created.tasks.narrated)?.status).toBe("running");
      const bundles = await readFile(
        join(
          env.compose.uploadRoot,
          "tenant",
          `narrated-${created.tasks.narrated}.e1`,
          "narrated.mp4",
        ),
      ).catch(() => null);
      expect(bundles).toBeNull();

      // Operator fixes the tool: a fresh project composes; the exhausted one stays exhausted.
      await rm(join(fakeDir, "fail"));
      expect(
        (await syncNarratedProject(store, alice, env, created.projectId)).compose.outcome,
      ).toBe("exhausted");
    } finally {
      store.close();
    }
  });

  it("recovers from a transient failure on the next attempt (new execution id, same binding)", async () => {
    const store = open(alice, true);
    try {
      const created = await createNarratedRequest(store, alice, env, input());
      await approveBoth(store, created);
      await writeFile(join(fakeDir, "fail"), "");
      expect(
        (await syncNarratedProject(store, alice, env, created.projectId)).compose.outcome,
      ).toBe("failed");
      await rm(join(fakeDir, "fail"));
      const sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose.outcome).toBe("composed");
      expect(sync.projectStatus).toBe("completed");
      const records = (await store.load(alice, created.projectId)) ?? [];
      const e2 = records.find((r) => r.id === `${created.tasks.narrated}.e2`);
      expect(e2?.kind === "execution" && e2.status).toBe("succeeded");
      expect(e2?.kind === "execution" && e2.requestSha256).toBe(created.argumentsSha256.compose);
      const art = records.find((r) => r.kind === "artifact" && r.taskId === created.tasks.narrated);
      expect(art?.kind === "artifact" && art.locator?.bundle).toBe(
        `narrated-${created.tasks.narrated}.e2`,
      );
    } finally {
      store.close();
    }
  });

  it("refuses tampered inputs and outputs whose duration does not match the dialogue", async () => {
    const store = open(alice, true);
    try {
      const created = await createNarratedRequest(store, alice, env, input());
      await approveBoth(store, created);
      // Dialogue bytes altered on disk after verification -> compose fails closed.
      const records = (await store.load(alice, created.projectId)) ?? [];
      const dialogue = records.find(
        (r) => r.kind === "artifact" && r.taskId === created.tasks.dialogue,
      );
      if (dialogue?.kind !== "artifact" || !dialogue.locator)
        throw new Error("dialogue artifact missing");
      const wavFile = join(
        env.compose.uploadRoot,
        "tenant",
        dialogue.locator.bundle,
        dialogue.locator.relativePath,
      );
      const original = await readFile(wavFile);
      await appendFile(wavFile, Buffer.from([0, 0]));
      let sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose).toEqual({
        outcome: "failed",
        errorCode: "COMPOSE_INPUT_TAMPERED",
        attempt: 1,
      });
      expect(await ffmpegCalls()).toHaveLength(0);
      await writeFile(wavFile, original);
      // Tool produced a container of the wrong length -> rejected, no artifact.
      await writeFile(join(fakeDir, "out.mp4"), probeOnlyMp4(EXPECTED_DURATION + 1));
      sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose).toEqual({
        outcome: "failed",
        errorCode: "COMPOSE_DURATION_MISMATCH",
        attempt: 2,
      });
      expect(sync.projectStatus).toBe("active");
      await writeFile(join(fakeDir, "out.mp4"), probeOnlyMp4(EXPECTED_DURATION));
      sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose.outcome).toBe("composed");
      expect(sync.projectStatus).toBe("completed");
    } finally {
      store.close();
    }
  });

  it("rejects a request file whose compose spec no longer matches the bound execution", async () => {
    const store = open(alice, true);
    try {
      const created = await createNarratedRequest(store, alice, env, input());
      await approveBoth(store, created);
      const file = join(env.video.requestRoot, "tenant", `${created.projectId}.json`);
      const parsed = JSON.parse(await readFile(file, "utf8"));
      parsed.compose.musicVolume = 0.4;
      await writeFile(file, JSON.stringify(parsed));
      const sync = await syncNarratedProject(store, alice, env, created.projectId);
      expect(sync.compose).toEqual({ outcome: "error", detail: "REQUEST_BINDING_MISMATCH" });
      expect(sync.projectStatus).toBe("active");
      expect(await ffmpegCalls()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it.runIf(HAVE_REAL_FFMPEG)(
    "real ffmpeg: bed + dialogue + subtitles + cleared music -> probeable MP4 with both streams",
    async () => {
      // A genuine 1 s silent bed so the loop/trim path is exercised.
      const bed = join(root, "bed.mp4");
      await execFileAsync(REAL_FFMPEG, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=64x64:rate=10",
        "-t",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        bed,
      ]);
      mpt.videoBody = await readFile(bed);
      env.compose.ffmpegBin = REAL_FFMPEG;
      const subtitles = await exists(REAL_FONT);
      const store = open(alice, true);
      try {
        const created = await createNarratedRequest(store, alice, env, {
          ...input(),
          subtitles,
          music: true,
        });
        await approveBoth(store, created);
        const sync = await syncNarratedProject(store, alice, env, created.projectId);
        expect(sync.compose.outcome).toBe("composed");
        if (sync.compose.outcome !== "composed") throw new Error("unreachable");
        expect(Math.abs(sync.compose.durationSeconds - EXPECTED_DURATION)).toBeLessThanOrEqual(
          0.35,
        );
        expect(sync.projectStatus).toBe("completed");
        const records = (await store.load(alice, created.projectId)) ?? [];
        const art = records.find(
          (r) => r.kind === "artifact" && r.taskId === created.tasks.narrated,
        );
        if (art?.kind !== "artifact" || !art.locator) throw new Error("artifact missing");
        const out = join(
          env.compose.uploadRoot,
          "tenant",
          art.locator.bundle,
          art.locator.relativePath,
        );
        const probe = await execFileAsync(REAL_FFMPEG, ["-hide_banner", "-i", out]).catch(
          (e: { stderr: string }) => e,
        );
        expect(probe.stderr).toMatch(/Stream #0:\d.*Video: h264/);
        expect(probe.stderr).toMatch(/Stream #0:\d.*Audio: aac/);
      } finally {
        store.close();
      }
    },
    60000,
  );
});
