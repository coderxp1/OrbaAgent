import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MoneyPrinterClient, parseRightsManifest } from "./moneyPrinterProvider.js";
import { SqliteProjectStore } from "./sqliteStore.js";
import { FakeInstallation, JOB, KEY, MP4 } from "./testing/fakeMoneyPrinter.js";
import {
  type VideoWorkflowEnv,
  VideoWorkflowError,
  createVideoRequest,
  decideVideoApproval,
  renderRequestFromInput,
  syncVideoProject,
} from "./videoWorkflow.js";

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const alice = { tenantId: "tenant", userId: "alice" };
const bob = { tenantId: "tenant", userId: "bob" };
const footageBytes = Buffer.from("owned synthetic footage");
const audioBytes = Buffer.from("owned synthetic audio");

describe("user-facing video workflow (request -> approval -> single submission -> sync)", () => {
  let fake: FakeInstallation;
  let root: string;
  let env: VideoWorkflowEnv;
  let manifestText: string;
  const open = (scope: { tenantId: string; userId: string }, create = false) =>
    (create ? SqliteProjectStore.createIsolated : SqliteProjectStore.openExisting)(
      join(root, "store.sqlite"),
      { scope, authorize: () => true },
    );
  beforeEach(async () => {
    fake = new FakeInstallation();
    await fake.start();
    root = await mkdtemp(join(tmpdir(), "video-wf-"));
    const rightsRoot = join(root, "rights");
    await mkdir(join(rightsRoot, "footage"), { recursive: true });
    await mkdir(join(rightsRoot, "narration"), { recursive: true });
    await writeFile(join(rightsRoot, "footage", "synthetic-01.mp4"), footageBytes);
    await writeFile(join(rightsRoot, "narration", "owned.wav"), audioBytes);
    manifestText = JSON.stringify({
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
        { audioFile: "owned.wav", sha256: hash(audioBytes), provider: "owner", rights: "owned" },
      ],
      fonts: [{ fileName: "BeVietnamPro-Bold.ttf", license: "OFL-1.1", source: "installed" }],
    });
    env = {
      client: new MoneyPrinterClient({ baseUrl: fake.baseUrl, apiKey: KEY, timeoutMs: 3000 }),
      manifest: parseRightsManifest(manifestText),
      rightsRoot,
      uploadRoot: join(root, "uploads"),
      requestRoot: join(root, "requests"),
      workerId: "web",
    };
  });
  afterEach(async () => {
    await fake.stop();
    await rm(root, { recursive: true, force: true });
  });
  const input = () => ({
    subject: "Autumn market opening",
    script: "A short, rights-cleared verification script for the autumn market opening.",
  });

  it("only user text is accepted; footage, voice, font and audio come from the manifest", () => {
    const manifest = parseRightsManifest(manifestText);
    const render = renderRequestFromInput(
      { ...input(), footage: ["stolen.mp4"], voiceName: "en-US-X", fontFileName: "Arial.ttf" },
      manifest,
    );
    expect(render.footage).toEqual(["synthetic-01.mp4"]);
    expect(render.voiceName).toBe("no-voice");
    expect(render.backgroundAudioFile).toBe("owned.wav");
    expect(render.fontFileName).toBe("BeVietnamPro-Bold.ttf");
    expect(render.subtitles).toBe(false);
    expect(() => renderRequestFromInput({ ...input(), subject: "x [orba:y]" }, manifest)).toThrow(
      "INVALID_SUBJECT",
    );
    expect(() => renderRequestFromInput({ ...input(), script: "short" }, manifest)).toThrow(
      "INVALID_SCRIPT",
    );
    expect(() => renderRequestFromInput({ ...input(), aspect: "4:3" }, manifest)).toThrow(
      "INVALID_ASPECT",
    );
    const noVoice = parseRightsManifest(
      JSON.stringify({ ...JSON.parse(manifestText), narration: [] }),
    );
    try {
      renderRequestFromInput(input(), noVoice);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(VideoWorkflowError);
      expect((error as VideoWorkflowError).status).toBe(503);
    }
  });

  it("request -> approval -> exactly one submission -> sync to a verified, owner-only artifact", async () => {
    const store = open(alice, true);
    try {
      const created = await createVideoRequest(store, alice, env, input());
      expect(fake.requests).toHaveLength(0);
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.kind === "project")?.status).toBe("active");
      expect(records.find((r) => r.kind === "task")?.status).toBe("running");
      expect(records.find((r) => r.kind === "execution")?.status).toBe("queued");
      expect(records.find((r) => r.kind === "approval")?.status).toBe("pending");
      const requestFile = join(env.requestRoot, "tenant", `${created.projectId}.json`);
      expect((await stat(requestFile)).mode & 0o077).toBe(0);
      expect(JSON.parse(await readFile(requestFile, "utf8")).userId).toBe("alice");

      // Another user in the same tenant cannot see, approve or sync it.
      const other = open(bob);
      try {
        expect(await other.load(bob, created.projectId)).toBeNull();
        await expect(
          decideVideoApproval(
            other,
            bob,
            env,
            created.projectId,
            created.approvalId,
            1,
            "approved",
          ),
        ).rejects.toThrow("NOT_FOUND");
        await expect(syncVideoProject(other, bob, env, created.projectId)).rejects.toThrow(
          "NOT_FOUND",
        );
      } finally {
        other.close();
      }
      expect(fake.requests).toHaveLength(0);

      // Sync before approval does nothing (no dispatch exists yet).
      expect((await syncVideoProject(store, alice, env, created.projectId)).jobs).toEqual([]);

      const decided = await decideVideoApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        created.approvalVersion,
        "approved",
      );
      expect(decided.decision).toBe("approved");
      if (decided.decision !== "approved") throw new Error("unreachable");
      expect(decided.dispatch.outcome).toBe("submitted");
      const posts = () => fake.requests.filter((r) => r.url === "/api/v1/videos");
      expect(posts()).toHaveLength(1);
      const payload = JSON.parse(posts()[0].body.toString("utf8"));
      expect(payload).toMatchObject({
        video_source: "local",
        voice_name: "no-voice",
        bgm_type: "custom",
        font_name: "BeVietnamPro-Bold.ttf",
        subtitle_enabled: false,
      });
      expect(payload.video_subject).toContain("Autumn market opening [orba:");

      // Provider still processing: sync reconciles, nothing else.
      fake.state = 4;
      let sync = await syncVideoProject(store, alice, env, created.projectId);
      expect(sync.jobs[0]).toMatchObject({
        status: "submitted",
        action: "reconciled",
        executionStatus: "running",
      });
      expect(posts()).toHaveLength(1);

      // Provider done: sync ingests, verifies and completes the task.
      fake.state = 1;
      sync = await syncVideoProject(store, alice, env, created.projectId);
      expect(sync.jobs[0]).toMatchObject({
        action: "ingested",
        detail: "verified",
        providerJobId: JOB,
      });
      const after = (await store.load(alice, created.projectId)) ?? [];
      const artifact = after.find((r) => r.kind === "artifact");
      expect(artifact?.kind === "artifact" && artifact.status).toBe("verified");
      expect(artifact?.kind === "artifact" && artifact.sha256).toBe(hash(MP4));
      expect(artifact?.kind === "artifact" && artifact.locator?.workspace).toBe("tenant");
      expect(after.find((r) => r.kind === "task")?.status).toBe("completed");
      expect(after.find((r) => r.id === created.executionId)?.status).toBe("succeeded");
      const downloads = () => fake.requests.filter((r) => r.url.endsWith("/final-1.mp4")).length;
      const before = downloads();
      sync = await syncVideoProject(store, alice, env, created.projectId);
      expect(downloads()).toBe(before);
      expect(posts()).toHaveLength(1);
      // Replaying the same decision is idempotent: no second dispatch, no second POST.
      const replay = await decideVideoApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "approved",
      );
      expect(replay.decision === "approved" && replay.dispatch.outcome).toBe("nothing_to_dispatch");
      // A different decision on the consumed approval is refused.
      await expect(
        decideVideoApproval(
          store,
          alice,
          env,
          created.projectId,
          created.approvalId,
          3,
          "rejected",
        ),
      ).rejects.toThrow();
      expect(posts()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("rejecting the approval never contacts the provider", async () => {
    const store = open(alice, true);
    try {
      const created = await createVideoRequest(store, alice, env, input());
      const decided = await decideVideoApproval(
        store,
        alice,
        env,
        created.projectId,
        created.approvalId,
        1,
        "rejected",
      );
      expect(decided.decision).toBe("rejected");
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.kind === "approval")?.status).toBe("rejected");
      expect(await store.listDispatches(alice, created.projectId)).toEqual([]);
      expect(fake.requests).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("an uncertain submission stays unknown across syncs and is never resubmitted", async () => {
    const store = open(alice, true);
    try {
      const created = await createVideoRequest(store, alice, env, input());
      fake.createMode = "http500";
      const decided = await decideVideoApproval(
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
      const posts = () => fake.requests.filter((r) => r.url === "/api/v1/videos");
      expect(posts()).toHaveLength(1);
      fake.createMode = "accept";
      for (let i = 0; i < 3; i += 1) {
        const sync = await syncVideoProject(store, alice, env, created.projectId);
        expect(sync.jobs[0].status).toBe("unknown");
        expect(sync.jobs[0].action).toBe("none");
      }
      expect(posts()).toHaveLength(1);
      const records = (await store.load(alice, created.projectId)) ?? [];
      expect(records.find((r) => r.id === created.executionId)?.status).toBe("unknown");
    } finally {
      store.close();
    }
  });

  it("a tampered request file cannot be dispatched under the approved binding", async () => {
    const store = open(alice, true);
    try {
      const created = await createVideoRequest(store, alice, env, input());
      const file = join(env.requestRoot, "tenant", `${created.projectId}.json`);
      const stored = JSON.parse(await readFile(file, "utf8"));
      stored.request.script = `${stored.request.script} (edited after approval)`;
      await writeFile(file, JSON.stringify(stored));
      await expect(
        decideVideoApproval(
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
    } finally {
      store.close();
    }
  });
});
