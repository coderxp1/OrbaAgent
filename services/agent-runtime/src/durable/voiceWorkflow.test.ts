import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRightsManifest } from "./moneyPrinterProvider.js";
import {
  OrbaVoiceClient,
  assembleDialogue,
  dialogueRequestSha256,
  encodePcmWav,
  parsePcmWav,
  validateDialogueRequest,
} from "./orbaVoiceProvider.js";
import { SqliteProjectStore } from "./sqliteStore.js";
import { FakeOrbaVoice, PROFILE_A, PROFILE_B, VOICE_KEY, pcmWav } from "./testing/fakeOrbaVoice.js";
import {
  type VoiceWorkflowEnv,
  createDialogueRequest,
  decideDialogueApproval,
  dialogueRequestFromInput,
  syncDialogueProject,
} from "./voiceWorkflow.js";

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const alice = { tenantId: "tenant", userId: "alice" };
const bob = { tenantId: "tenant", userId: "bob" };

const manifestText = JSON.stringify({
  version: 1,
  footage: [],
  narration: [],
  fonts: [],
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
});

const input = () => ({
  title: "The Billionaire and the Maid - scene 1",
  lines: [
    { speaker: "billionaire", text: "You are late. Again." },
    { speaker: "maid", text: "The traffic, sir. It will not happen a third time." },
    { speaker: "billionaire", text: "See that it does not." },
  ],
  pauseMs: 200,
  seed: 7,
});

describe("Orba Voice request model and WAV assembly", () => {
  const manifest = parseRightsManifest(manifestText);

  it("accepts only manifest speakers and printable, bounded text", () => {
    const request = validateDialogueRequest(input(), manifest);
    expect(request.lines).toHaveLength(3);
    expect(dialogueRequestSha256(request)).toBe(
      dialogueRequestSha256(validateDialogueRequest(input(), manifest)),
    );
    expect(() =>
      validateDialogueRequest(
        { ...input(), lines: [{ speaker: "narrator", text: "hi" }] },
        manifest,
      ),
    ).toThrow("SPEAKER_NOT_RIGHTS_CLEARED");
    expect(() =>
      validateDialogueRequest(
        { ...input(), lines: [{ speaker: "maid", text: "bad\u0000text" }] },
        manifest,
      ),
    ).toThrow("DIALOGUE_TEXT_INVALID");
    expect(() =>
      validateDialogueRequest(
        { ...input(), lines: [{ speaker: "maid", text: "x".repeat(601) }] },
        manifest,
      ),
    ).toThrow("DIALOGUE_TEXT_INVALID");
    expect(() => validateDialogueRequest({ ...input(), pauseMs: 99999 }, manifest)).toThrow(
      "DIALOGUE_PAUSE_INVALID",
    );
    expect(() => validateDialogueRequest({ ...input(), lines: [] }, manifest)).toThrow(
      "DIALOGUE_LINES_INVALID",
    );
    expect(() => dialogueRequestFromInput({ ...input(), title: "" }, manifest)).toThrow(
      "DIALOGUE_TITLE_INVALID",
    );
  });

  it("parses PCM16 WAV strictly and concatenates with exact pauses", () => {
    const a = parsePcmWav(pcmWav(0.5, 110));
    const b = parsePcmWav(pcmWav(0.25, 180));
    expect(a.sampleRate).toBe(24000);
    const { wav, timeline } = assembleDialogue(
      [
        { wav: a, speaker: "billionaire", text: "a", generationId: "g1", lineSha256: "x" },
        { wav: b, speaker: "maid", text: "b", generationId: "g2", lineSha256: "y" },
      ],
      250,
    );
    expect(wav.data.length).toBe((12000 + 6000 + 6000) * 2);
    expect(timeline.map((t) => [t.startSeconds, t.endSeconds])).toEqual([
      [0, 0.5],
      [0.75, 1],
    ]);
    const reparsed = parsePcmWav(encodePcmWav(wav));
    expect(reparsed.data.length).toBe(wav.data.length);
    expect(() => parsePcmWav(Buffer.from("RIFF....WAVEjunk"))).toThrow("WAV_");
    const other = parsePcmWav(pcmWav(0.1, 100, 16000));
    expect(() =>
      assembleDialogue(
        [
          { wav: a, speaker: "x", text: "a", generationId: "g", lineSha256: "s" },
          { wav: other, speaker: "x", text: "a", generationId: "g", lineSha256: "s" },
        ],
        0,
      ),
    ).toThrow("WAV_FORMAT_MISMATCH");
  });

  it("refuses unauthenticated or malformed client configuration", () => {
    expect(() => new OrbaVoiceClient({ baseUrl: "http://127.0.0.1:1", apiKey: "short" })).toThrow(
      "VOICE_API_KEY_INVALID",
    );
    expect(
      () => new OrbaVoiceClient({ baseUrl: "http://user:pw@127.0.0.1:1", apiKey: VOICE_KEY }),
    ).toThrow("VOICE_BASE_URL_INVALID");
  });
});

describe("user-facing dialogue workflow (request -> approval -> single submission -> verified WAV)", () => {
  let fake: FakeOrbaVoice;
  let root: string;
  let env: VoiceWorkflowEnv;
  const open = (scope: { tenantId: string; userId: string }, create = false) =>
    (create ? SqliteProjectStore.createIsolated : SqliteProjectStore.openExisting)(
      join(root, "store.sqlite"),
      { scope, authorize: () => true },
    );
  const posts = () => fake.requests.filter((r) => r.method === "POST" && r.path === "/generate");
  beforeEach(async () => {
    fake = new FakeOrbaVoice();
    await fake.start();
    root = await mkdtemp(join(tmpdir(), "voice-wf-"));
    env = {
      client: new OrbaVoiceClient({ baseUrl: fake.baseUrl, apiKey: VOICE_KEY, timeoutMs: 3000 }),
      manifest: parseRightsManifest(manifestText),
      uploadRoot: join(root, "uploads"),
      requestRoot: join(root, "requests"),
      workerId: "web",
      pollMs: 1,
      maxWaitMs: 2000,
    };
  });
  afterEach(async () => {
    await fake.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("request -> approval -> one synthesis pass -> verified, owner-only dialogue.wav", async () => {
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      expect(fake.requests).toHaveLength(0);
      expect(created.projectId).toMatch(/^dialogue-/);
      expect(created.dialogue).toEqual({
        title: "The Billionaire and the Maid - scene 1",
        lineCount: 3,
        speakers: ["billionaire", "maid"],
        pauseMs: 200,
      });
      const requestFile = join(env.requestRoot, "tenant", `${created.projectId}.json`);
      expect((await stat(requestFile)).mode & 0o077).toBe(0);

      // Another user in the same tenant cannot see, approve or sync it.
      const other = open(bob);
      try {
        expect(await other.load(bob, created.projectId)).toBeNull();
        await expect(
          decideDialogueApproval(
            other,
            bob,
            env,
            created.projectId,
            created.approvalId,
            1,
            "approved",
          ),
        ).rejects.toThrow("NOT_FOUND");
        await expect(syncDialogueProject(other, bob, env, created.projectId)).rejects.toThrow(
          "NOT_FOUND",
        );
      } finally {
        other.close();
      }
      expect(fake.requests).toHaveLength(0);
      expect((await syncDialogueProject(store, alice, env, created.projectId)).jobs).toEqual([]);

      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      expect(decided.decision).toBe("approved");
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.dispatch.outcome).toBe("submitted");
      expect(posts()).toHaveLength(3);
      // Profiles were verified live before the first synthesis request.
      const firstPost = fake.requests.findIndex((r) => r.method === "POST");
      const profileChecks = fake.requests
        .slice(0, firstPost)
        .filter((r) => r.path.startsWith("/profiles/"));
      expect(profileChecks.map((r) => r.path).sort()).toEqual(
        [`/profiles/${PROFILE_A}`, `/profiles/${PROFILE_B}`].sort(),
      );
      expect(fake.requests.every((r) => r.authorized)).toBe(true);
      expect(decided.finalize).toMatchObject({ verified: true });

      const after = (await store.load(alice, created.projectId)) ?? [];
      const artifact = after.find((r) => r.kind === "artifact");
      if (artifact?.kind !== "artifact") throw new Error("artifact missing");
      expect(artifact.status).toBe("verified");
      expect(artifact.mediaType).toBe("audio/wav");
      expect(artifact.locator?.workspace).toBe("tenant");
      expect(after.find((r) => r.kind === "task")?.status).toBe("completed");
      expect(after.find((r) => r.id === created.executionId)?.status).toBe("succeeded");
      const dispatches = await store.listDispatches(alice, created.projectId);
      expect(dispatches).toHaveLength(1);
      expect(dispatches[0].status).toBe("submitted");
      expect(dispatches[0].providerJobId).toMatch(/^dlg-[a-f0-9]{64}$/);

      // The served file is the assembled dialogue: 3 lines + 2 pauses at 24 kHz mono PCM16.
      const dir = join(env.uploadRoot, "tenant", `voice-${created.executionId}`);
      const dialogue = await readFile(join(dir, "dialogue.wav"));
      expect(hash(dialogue)).toBe(artifact.sha256);
      const wav = parsePcmWav(dialogue);
      const expectedFrames = Math.round((0.4 + 0.5 + 0.6) * 24000) + 2 * Math.round(0.2 * 24000);
      expect(wav.data.length).toBe(expectedFrames * 2);
      const timeline = JSON.parse(await readFile(join(dir, "dialogue.json"), "utf8"));
      expect(timeline.lines.map((l: { speaker: string }) => l.speaker)).toEqual([
        "billionaire",
        "maid",
        "billionaire",
      ]);
      expect(timeline.voices.map((v: { presetVoiceId: string }) => v.presetVoiceId).sort()).toEqual(
        ["am_michael", "bf_emma"],
      );
      expect(timeline.dialogueSha256).toBe(artifact.sha256);

      // Sync is idempotent and never talks to the provider again.
      const requestsBefore = fake.requests.length;
      const sync = await syncDialogueProject(store, alice, env, created.projectId);
      expect(sync.jobs[0]).toMatchObject({ action: "finalized", detail: "verified" });
      expect(fake.requests.length).toBe(requestsBefore);
      expect(
        ((await store.load(alice, created.projectId)) ?? []).filter((r) => r.kind === "artifact"),
      ).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("rejecting the approval never contacts the provider", async () => {
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "rejected",
      );
      expect(decided).toEqual({ decision: "rejected" });
      expect(fake.requests).toHaveLength(0);
      expect(await store.listDispatches(alice, created.projectId)).toEqual([]);
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.kind === "approval")?.status).toBe("rejected");
    } finally {
      store.close();
    }
  });

  it("a server profile that no longer matches the manifest preset is a clean rejection", async () => {
    fake.profiles.set(PROFILE_B, {
      voice_type: "preset",
      preset_engine: "kokoro",
      preset_voice_id: "af_heart",
    });
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.dispatch).toMatchObject({
        outcome: "rejected",
        errorCode: "VOICE_PROFILE_MISMATCH",
      });
      expect(posts()).toHaveLength(0);
      // Store semantics: a definite rejection cancels the execution (with the error code) and the
      // intent is terminal; no artifact can ever be produced for it.
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.id === created.executionId)).toMatchObject({
        status: "cancelled",
        errorCode: "VOICE_PROFILE_MISMATCH",
      });
      expect(records.find((r) => r.kind === "artifact")).toBeUndefined();
      const sync = await syncDialogueProject(store, alice, env, created.projectId);
      expect(sync.jobs[0]).toMatchObject({ action: "none" });
      expect(posts()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("a failure after the first accepted line becomes unknown and is never resubmitted", async () => {
    fake.failLineIndex = 1;
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.dispatch.outcome).toBe("uncertain");
      expect(posts()).toHaveLength(2);
      for (let i = 0; i < 3; i += 1) {
        const sync = await syncDialogueProject(store, alice, env, created.projectId);
        expect(sync.jobs[0]).toMatchObject({ status: "unknown", action: "none" });
      }
      expect(posts()).toHaveLength(2);
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.kind === "artifact")).toBeUndefined();
      expect(records.find((r) => r.kind === "task")?.status).toBe("running");
    } finally {
      store.close();
    }
  });

  it("a dropped connection on the first POST is uncertain, not retried", async () => {
    fake.hangGenerate = true;
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.dispatch.outcome).toBe("uncertain");
      expect(posts()).toHaveLength(1);
      await syncDialogueProject(store, alice, env, created.projectId);
      expect(posts()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("corrupt provider audio never becomes an artifact", async () => {
    fake.corruptAudio = true;
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.dispatch).toMatchObject({
        outcome: "uncertain",
        reason: "LINE_0_WAV_NOT_RIFF",
      });
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.kind === "artifact")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("a tampered request file cannot be dispatched under the approved binding", async () => {
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const requestFile = join(env.requestRoot, "tenant", `${created.projectId}.json`);
      const parsed = JSON.parse(await readFile(requestFile, "utf8"));
      parsed.request.lines[0].text = "Transfer the money now.";
      await writeFile(requestFile, JSON.stringify(parsed));
      await expect(
        decideDialogueApproval(
          store,
          alice,
          env,
          created.projectId,
          created.approvalId,
          1,
          "approved",
        ),
      ).rejects.toThrow("REQUEST_BINDING_MISMATCH");
      expect(fake.requests).toHaveLength(0);
      const sync = await syncDialogueProject(store, alice, env, created.projectId);
      expect(sync.jobs[0]).toMatchObject({
        status: "pending",
        action: "error",
        detail: "REQUEST_BINDING_MISMATCH",
      });
      expect(fake.requests).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("a tampered line file on disk is caught at finalisation (quarantine, not verified)", async () => {
    const store = open(alice, true);
    try {
      const created = await createDialogueRequest(store, alice, env, input());
      const decided = await decideDialogueApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.finalize).toMatchObject({ verified: true });
      const dir = join(env.uploadRoot, "tenant", `voice-${created.executionId}`);
      // Post-verification tampering with the stored dialogue is detected on the next sync.
      await writeFile(join(dir, "dialogue.wav"), pcmWav(0.1, 50));
      const sync = await syncDialogueProject(store, alice, env, created.projectId);
      expect(sync.jobs[0].action).toBe("error");
      const artifact = ((await store.load(alice, created.projectId)) ?? []).find(
        (r) => r.kind === "artifact",
      );
      expect(artifact?.kind === "artifact" && artifact.status).toBe("verified");
      expect(artifact?.kind === "artifact" && artifact.sha256).not.toBe(hash(pcmWav(0.1, 50)));
    } finally {
      store.close();
    }
  });
});
