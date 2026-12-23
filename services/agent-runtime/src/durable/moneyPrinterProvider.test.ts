import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DurableRecord } from "@orbaagent/shared/durable-contracts";
import { filesystemStorageKey } from "@orbaagent/shared/durable-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACTION_ID,
  MoneyPrinterClient,
  type MoneyPrinterRenderRequest,
  ProviderContractError,
  TOOL_ID,
  correlatedSubject,
  ingestMoneyPrinterArtifact,
  parseRightsManifest,
  recoverMoneyPrinterDispatch,
  renderRequestSha256,
  submitMoneyPrinterDispatch,
  validateRenderRequest,
} from "./moneyPrinterProvider.js";
import { reconcileMoneyPrinterJob } from "./moneyPrinterReader.js";
import { SqliteProjectStore } from "./sqliteStore.js";

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
import { FakeInstallation, JOB, KEY, MP4 } from "./testing/fakeMoneyPrinter.js";

const scope = { tenantId: "tenant", userId: "alice" };
const cmd = (id: string) => ({
  ...scope,
  projectId: "p",
  idempotencyKey: id,
  requestSha256: hash(id),
});

async function seed(file: string, argumentsSha256: string, targetId: string) {
  const epoch = Date.now() - 1000;
  const base = {
    ...scope,
    schemaVersion: 1 as const,
    version: 1,
    createdAt: epoch,
    updatedAt: epoch,
  };
  const binding = {
    ...scope,
    projectId: "p",
    taskId: "t",
    executionId: "e",
    tool: TOOL_ID,
    action: ACTION_ID,
    targetId,
    targetVersion: 1,
    argumentsSha256,
    policyVersion: "p1",
  };
  const records: DurableRecord[] = [
    {
      ...base,
      kind: "project",
      id: "p",
      title: "MPT adapter test",
      status: "draft",
      taskIds: ["t"],
      requiredTaskIds: ["t"],
    },
    {
      ...base,
      kind: "task",
      id: "t",
      projectId: "p",
      specVersion: 1,
      status: "pending",
      criteria: [{ id: "video", description: "Verified video", kind: "artifact", required: true }],
      evidence: [],
    },
    {
      ...base,
      kind: "execution",
      id: "e",
      projectId: "p",
      taskId: "t",
      taskSpecVersion: 1,
      operation: "execute",
      status: "queued",
      idempotencyKey: "job",
      requestSha256: argumentsSha256,
      attempt: 1,
      verifiedArtifactIds: [],
    },
    {
      ...base,
      kind: "approval",
      id: "a",
      binding,
      status: "pending",
      requestedBy: "alice",
      expiresAt: Date.now() + 60000,
    },
  ];
  const store = SqliteProjectStore.createIsolated(file, { scope, authorize: () => true });
  await store.commit(
    cmd("create"),
    records.map((record) => ({ record, expectedVersion: null })),
  );
  await store.commit(
    cmd("activate"),
    records
      .filter((r) => r.kind === "project" || r.kind === "task")
      .map((record) => ({
        record: {
          ...record,
          version: 2,
          updatedAt: Date.now(),
          status: record.kind === "project" ? "active" : "running",
        } as DurableRecord,
        expectedVersion: 1,
      })),
  );
  await store.decideApproval(cmd("approve"), "a", 1, "approved");
  const intent = await store.consumeApproval(cmd("consume"), "a", 2, binding);
  return { store, intentId: intent.dispatchIntentId };
}

describe("MoneyPrinterTurbo live adapter against a fake of the installed contract", () => {
  let fake: FakeInstallation;
  let root: string;
  let rightsRoot: string;
  let manifestText: string;
  const footageBytes = Buffer.from("rights-cleared synthetic footage bytes");
  const audioBytes = Buffer.from("RIFF owned synthetic audio bytes WAVEfmt ");
  beforeEach(async () => {
    fake = new FakeInstallation();
    await fake.start();
    root = await mkdtemp(join(tmpdir(), "orba-mpt-provider-"));
    rightsRoot = join(root, "rights");
    await rm(rightsRoot, { recursive: true, force: true });
    await (await import("node:fs/promises")).mkdir(join(rightsRoot, "footage"), {
      recursive: true,
    });
    await writeFile(join(rightsRoot, "footage", "synthetic-01.mp4"), footageBytes);
    await (await import("node:fs/promises")).mkdir(join(rightsRoot, "narration"), {
      recursive: true,
    });
    await writeFile(join(rightsRoot, "narration", "narration.wav"), audioBytes);
    manifestText = JSON.stringify({
      version: 1,
      footage: [
        {
          file: "synthetic-01.mp4",
          sha256: hash(footageBytes),
          license: "Orba-owned synthetic render",
          source: "infra/experiments/moneyprinterturbo/rights/make_rights_cleared_assets.sh",
          rightsHolder: "Orba",
        },
      ],
      narration: [
        { voiceName: "en-US-TestVoice", provider: "test", rights: "fixture only" },
        {
          audioFile: "narration.wav",
          sha256: hash(audioBytes),
          provider: "owner",
          rights: "owned",
        },
      ],
      fonts: [
        { fileName: "DejaVuSans.ttf", license: "Bitstream Vera / DejaVu", source: "fontconfig" },
      ],
    });
  });
  afterEach(async () => {
    await fake.stop();
    await rm(root, { recursive: true, force: true });
  });
  const request = (): MoneyPrinterRenderRequest => ({
    subject: "Orba adapter test",
    script: "A short rights-cleared verification script.",
    footage: ["synthetic-01.mp4"],
    aspect: "9:16",
    clipDurationSeconds: 3,
    concatMode: "sequential",
    subtitles: true,
    fontFileName: "DejaVuSans.ttf",
    voiceName: "en-US-TestVoice",
    threads: 2,
  });
  const client = (extra: Partial<ConstructorParameters<typeof MoneyPrinterClient>[0]> = {}) =>
    new MoneyPrinterClient({ baseUrl: fake.baseUrl, apiKey: KEY, timeoutMs: 3000, ...extra });

  it("rejects manifests without provenance and requests outside the manifest", () => {
    const manifest = parseRightsManifest(manifestText);
    expect(manifest.footage).toHaveLength(1);
    expect(() =>
      parseRightsManifest(
        JSON.stringify({
          version: 1,
          footage: [{ file: "x.mp4", sha256: "0".repeat(64) }],
          narration: [],
          fonts: [],
        }),
      ),
    ).toThrow("RIGHTS_MANIFEST_FOOTAGE_ENTRY");
    expect(() =>
      validateRenderRequest({ ...request(), footage: ["tiktok-clip.mp4"] }, manifest),
    ).toThrow("FOOTAGE_NOT_RIGHTS_CLEARED");
    expect(() =>
      validateRenderRequest({ ...request(), fontFileName: "MicrosoftYaHeiBold.ttc" }, manifest),
    ).toThrow("FONT_NOT_RIGHTS_CLEARED");
    expect(() =>
      validateRenderRequest({ ...request(), voiceName: "en-AU-NatashaNeural-Female" }, manifest),
    ).toThrow("VOICE_NOT_RIGHTS_CLEARED");
    expect(() => validateRenderRequest({ ...request(), voiceName: undefined }, manifest)).toThrow(
      "RENDER_NARRATION_CHOICE",
    );
    expect(() => validateRenderRequest({ ...request(), subject: "x [orba:y]" }, manifest)).toThrow(
      "RENDER_SUBJECT",
    );
    const a = renderRequestSha256(validateRenderRequest(request(), manifest));
    const b = renderRequestSha256(validateRenderRequest({ ...request(), threads: 3 }, manifest));
    expect(a).not.toBe(b);
  });

  it("accepts the manifest produced by infra/experiments/moneyprinterturbo/rights (when present)", async () => {
    const generated = process.env.MPT_RIGHTS_OUT ?? "/home/orba-ai/orba-phase2/mpt-rights";
    const text = await readFile(join(generated, "RIGHTS.json"), "utf8").catch(() => null);
    if (text === null) return; // generated assets live outside the repo
    const parsed = parseRightsManifest(text);
    expect(parsed.footage.length).toBeGreaterThan(0);
    expect(parsed.fonts.map((f) => f.fileName)).toContain("BeVietnamPro-Bold.ttf");
    for (const f of parsed.footage) {
      const bytes = await readFile(join(generated, "footage", f.file));
      expect(hash(bytes)).toBe(f.sha256);
    }
    const validated = validateRenderRequest(
      {
        ...request(),
        footage: parsed.footage.map((f) => f.file),
        fontFileName: "BeVietnamPro-Bold.ttf",
        voiceName: undefined,
        narrationFile: parsed.narration.find((n) => n.audioFile)?.audioFile,
      },
      parsed,
    );
    expect(validated.footage).toHaveLength(parsed.footage.length);
  });

  it("requires a credential unless loopback is explicitly allowed and never serializes it", () => {
    expect(() => new MoneyPrinterClient({ baseUrl: fake.baseUrl })).toThrow(
      "PROVIDER_CREDENTIAL_REQUIRED",
    );
    expect(
      () =>
        new MoneyPrinterClient({
          baseUrl: "https://mpt.example",
          allowUnauthenticatedLoopback: true,
        }),
    ).toThrow("PROVIDER_CREDENTIAL_REQUIRED");
    expect(
      new MoneyPrinterClient({ baseUrl: fake.baseUrl, allowUnauthenticatedLoopback: true })
        .loopback,
    ).toBe(true);
    expect(JSON.stringify(client())).not.toContain(KEY);
  });

  it("submits once with the installed contract, survives restart, reconciles and ingests a verified owner-only artifact", async () => {
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(request(), manifest);
    const c = client();
    const file = join(root, "project.sqlite");
    let { store, intentId } = await seed(file, renderRequestSha256(validated), c.instanceKey);
    try {
      const outcome = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client: c,
        manifest,
        rightsRoot,
        workerId: "worker-1",
      });
      expect(outcome.outcome).toBe("submitted");
      if (outcome.outcome !== "submitted") throw new Error("unreachable");
      expect(outcome.providerJobId).toBe(JOB);
      const upload = fake.requests.find((r) => r.url === "/api/v1/video_materials");
      const create = fake.requests.filter((r) => r.url === "/api/v1/videos");
      expect(upload?.headers["x-api-key"]).toBe(KEY);
      expect(upload?.headers["x-task-id"]).toBe(intentId);
      expect(upload?.body.toString("latin1")).toContain("rights-cleared synthetic footage bytes");
      expect(create).toHaveLength(1);
      const payload = JSON.parse(create[0].body.toString("utf8"));
      expect(payload).toMatchObject({
        video_subject: correlatedSubject("Orba adapter test", intentId),
        video_source: "local",
        bgm_type: "none",
        video_count: 1,
        voice_name: "en-US-TestVoice",
        font_name: "DejaVuSans.ttf",
        video_materials: [{ provider: "local", url: `${"a".repeat(32)}.mp4`, duration: 0 }],
      });
      expect(payload).not.toHaveProperty("pexels_api_keys");
      expect(create[0].url).not.toContain(KEY);
      expect((await store.getDispatch(scope, intentId)).status).toBe("submitted");
      // Restart: a fresh process with only the SQLite receipt.
      store.close();
      store = SqliteProjectStore.openExisting(file, { scope, authorize: () => true });
      const receipt = await reconcileMoneyPrinterJob(
        store,
        scope,
        cmd("observe"),
        intentId,
        c.reader,
      );
      expect(receipt.executionStatus).toBe("succeeded");
      expect(receipt.artifactPaths).toEqual([`/tasks/${JOB}/final-1.mp4`]);
      const uploadRoot = join(root, "uploads");
      const ingest = await ingestMoneyPrinterArtifact(store, scope, cmd("ingest"), intentId, c, {
        uploadRoot,
        artifactPaths: receipt.artifactPaths,
        completeTask: true,
      });
      expect(ingest.verified).toBe(true);
      expect(ingest.sha256).toBe(hash(MP4));
      expect(ingest.bytes).toBe(MP4.length);
      const stored = await readFile(join(uploadRoot, "tenant", "mpt-e", "final-1.mp4"));
      expect(hash(stored)).toBe(hash(MP4));
      expect((await stat(join(uploadRoot, "tenant", "mpt-e", "final-1.mp4"))).mode & 0o077).toBe(0);
      expect(await readdir(join(uploadRoot, "tenant", "mpt-e"))).toEqual(["final-1.mp4"]);
      const key = filesystemStorageKey("tenant", "mpt-e", ["final-1.mp4"]);
      const artifact = await store.findVerifiedArtifact(scope, key);
      expect(artifact?.kind).toBe("artifact");
      if (artifact?.kind !== "artifact") throw new Error("unreachable");
      expect(artifact.status).toBe("verified");
      expect(artifact.access).toBe("owner");
      expect(artifact.sha256).toBe(hash(MP4));
      const records = (await store.load(scope, "p")) ?? [];
      const task = records.find((r) => r.id === "t");
      expect(task?.kind === "task" && task.evidence[0]?.artifactSha256).toBe(hash(MP4));
      expect(task?.status).toBe("completed");
      expect(
        records.filter((r) => r.kind === "execution" && r.operation === "verify"),
      ).toHaveLength(1);
      expect(records.find((r) => r.id === "e.verify")?.status).toBe("succeeded");
      // Idempotent re-ingest: same command, no second download.
      const downloads = fake.requests.filter((r) => r.url.endsWith("/final-1.mp4")).length;
      const again = await ingestMoneyPrinterArtifact(store, scope, cmd("ingest"), intentId, c, {
        uploadRoot,
        artifactPaths: receipt.artifactPaths,
        completeTask: true,
      });
      expect(again).toEqual(ingest);
      expect(fake.requests.filter((r) => r.url.endsWith("/final-1.mp4")).length).toBe(downloads);
      // Wrong user: no record, no file access, no provider traffic.
      const bob = SqliteProjectStore.openExisting(file, {
        scope: { ...scope, userId: "bob" },
        authorize: () => true,
      });
      try {
        const before = fake.requests.length;
        expect(await bob.findVerifiedArtifact({ ...scope, userId: "bob" }, key)).toBeNull();
        await expect(
          ingestMoneyPrinterArtifact(
            bob,
            { ...scope, userId: "bob" },
            { ...cmd("bob"), userId: "bob" },
            intentId,
            c,
            { uploadRoot, artifactPaths: receipt.artifactPaths },
          ),
        ).rejects.toThrow("NOT_FOUND");
        expect(fake.requests.length).toBe(before);
      } finally {
        bob.close();
      }
      // Policy denial before any network.
      const denied = SqliteProjectStore.openExisting(file, {
        scope,
        authorize: (r) => r.operation !== "reconcile",
      });
      try {
        const before = fake.requests.length;
        await expect(
          ingestMoneyPrinterArtifact(denied, scope, cmd("denied"), intentId, c, {
            uploadRoot,
            artifactPaths: receipt.artifactPaths,
          }),
        ).rejects.toThrow("POLICY_DENIED");
        expect(fake.requests.length).toBe(before);
      } finally {
        denied.close();
      }
      expect(fake.requests.filter((r) => r.url === "/api/v1/videos")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("ends the execution as cancelled on a definite 4xx and never resubmits", async () => {
    fake.createMode = "reject429";
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(request(), manifest);
    const c = client();
    const { store, intentId } = await seed(
      join(root, "p.sqlite"),
      renderRequestSha256(validated),
      c.instanceKey,
    );
    try {
      const outcome = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client: c,
        manifest,
        rightsRoot,
        workerId: "worker-1",
      });
      expect(outcome).toMatchObject({ outcome: "rejected", errorCode: "PROVIDER_REJECTED_429" });
      const execution = ((await store.load(scope, "p")) ?? []).find((r) => r.id === "e");
      expect(execution?.kind === "execution" && execution.status).toBe("cancelled");
      expect(execution?.kind === "execution" && execution.errorCode).toBe("PROVIDER_REJECTED_429");
      const intent = await store.getDispatch(scope, intentId);
      expect(intent.providerJobId).toBeNull();
      expect(await store.claimNextDispatch(scope, "p", "worker-1")).toBeNull();
      const second = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client: c,
        manifest,
        rightsRoot,
        workerId: "worker-1",
      });
      expect(second.outcome).toBe("nothing_to_dispatch");
      expect(fake.requests.filter((r) => r.url === "/api/v1/videos")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("rejects a binding whose arguments differ from the validated request before any network", async () => {
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(request(), manifest);
    const c = client();
    const { store } = await seed(
      join(root, "p.sqlite"),
      hash("different-arguments"),
      c.instanceKey,
    );
    try {
      const outcome = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client: c,
        manifest,
        rightsRoot,
        workerId: "worker-1",
      });
      expect(outcome).toMatchObject({ outcome: "rejected", errorCode: "BINDING_MISMATCH" });
      expect(fake.requests).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it.each(["http500", "garbage"] as const)(
    "marks %s submissions unknown immediately and recovers only by exact identity",
    async (mode) => {
      fake.createMode = mode;
      const manifest = parseRightsManifest(manifestText);
      const validated = validateRenderRequest(request(), manifest);
      const c = client();
      const { store, intentId } = await seed(
        join(root, "p.sqlite"),
        renderRequestSha256(validated),
        c.instanceKey,
      );
      try {
        const outcome = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
          client: c,
          manifest,
          rightsRoot,
          workerId: "worker-1",
        });
        expect(outcome.outcome).toBe("uncertain");
        const execution = () =>
          (store.load(scope, "p") as Promise<readonly DurableRecord[]>).then((rs) =>
            rs.find((r) => r.id === "e"),
          );
        expect((await execution())?.status).toBe("unknown");
        expect(await store.claimNextDispatch(scope, "p", "worker-1")).toBeNull();
        // Nothing on the provider side matches: still uncertain, no new POST.
        expect(await recoverMoneyPrinterDispatch(store, scope, intentId, validated, c)).toEqual({
          recovered: false,
        });
        expect((await execution())?.status).toBe("unknown");
        // A decoy task with a different script must not be adopted.
        fake.tasks.push({
          task_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          params: {
            video_subject: correlatedSubject("Orba adapter test", intentId),
            video_script: "different",
          },
        });
        expect(
          (await recoverMoneyPrinterDispatch(store, scope, intentId, validated, c)).recovered,
        ).toBe(false);
        // The real task (provider accepted the request although the response was lost).
        fake.tasks.push({
          task_id: JOB,
          params: {
            video_subject: correlatedSubject("Orba adapter test", intentId),
            video_script: validated.script,
          },
        });
        const recovered = await recoverMoneyPrinterDispatch(store, scope, intentId, validated, c);
        expect(recovered).toEqual({ recovered: true, providerJobId: JOB });
        expect((await execution())?.status).toBe("running");
        expect((await store.getDispatch(scope, intentId)).providerJobId).toBe(JOB);
        const receipt = await reconcileMoneyPrinterJob(
          store,
          scope,
          cmd("observe"),
          intentId,
          c.reader,
        );
        expect(receipt.executionStatus).toBe("succeeded");
        expect(fake.requests.filter((r) => r.url === "/api/v1/videos")).toHaveLength(1);
        expect(
          fake.requests.every(
            (r) =>
              r.method === "GET" ||
              r.url !== "/api/v1/videos" ||
              r === fake.requests.find((x) => x.url === "/api/v1/videos"),
          ),
        ).toBe(true);
      } finally {
        store.close();
      }
    },
  );

  it("refuses owned narration files on the API path (installed server resolves them inside the task dir only)", () => {
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(
      { ...request(), voiceName: undefined, narrationFile: "narration.wav" },
      manifest,
    );
    expect(validated.narrationFile).toBe("narration.wav");
    expect(() => client().buildPayload(validated, "i", [`${"a".repeat(32)}.mp4`])).toThrow(
      "NARRATION_FILE_REQUIRES_CLI_PATH",
    );
    const payload = client().buildPayload(validateRenderRequest(request(), manifest), "i", [
      `${"a".repeat(32)}.mp4`,
    ]);
    expect(payload).not.toHaveProperty("custom_audio_file");
    expect(payload.video_source).toBe("local");
    expect(payload.bgm_type).toBe("none");
  });

  it("uploads owned background audio through /musics and submits bgm_type custom", async () => {
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(
      { ...request(), backgroundAudioFile: "narration.wav" },
      manifest,
    );
    expect(() =>
      validateRenderRequest({ ...request(), backgroundAudioFile: "stolen.mp3" }, manifest),
    ).toThrow("BACKGROUND_AUDIO_NOT_RIGHTS_CLEARED");
    expect(renderRequestSha256(validated)).not.toBe(
      renderRequestSha256(validateRenderRequest(request(), manifest)),
    );
    const c = client();
    const { store, intentId } = await seed(
      join(root, "bgm.sqlite"),
      renderRequestSha256(validated),
      c.instanceKey,
    );
    try {
      const outcome = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client: c,
        manifest,
        rightsRoot,
        workerId: "worker-1",
      });
      expect(outcome.outcome).toBe("submitted");
      const music = fake.requests.find((r) => r.url === "/api/v1/musics");
      expect(music?.body.toString("latin1")).toContain("owned synthetic audio bytes");
      const create = fake.requests.filter((r) => r.url === "/api/v1/videos");
      expect(create).toHaveLength(1);
      expect(JSON.parse(create[0].body.toString("utf8"))).toMatchObject({
        bgm_type: "custom",
        bgm_file: `${"b".repeat(32)}.wav`,
        bgm_volume: 0.2,
        voice_name: "en-US-TestVoice",
      });
      expect(() => c.buildPayload(validated, intentId, [`${"a".repeat(32)}.mp4`])).toThrow(
        "STORED_BACKGROUND_AUDIO_MISMATCH",
      );
    } finally {
      store.close();
    }
  });

  it("store: lease, receipt-conflict and recoverability guards on the new dispatch methods", async () => {
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(request(), manifest);
    const c = client();
    const { store } = await seed(
      join(root, "s.sqlite"),
      renderRequestSha256(validated),
      c.instanceKey,
    );
    const claim = await store.claimNextDispatch(scope, "p", "worker-1");
    if (!claim?.leaseToken) throw new Error("claim expected");
    await expect(store.bindRecoveredReceipt(scope, claim.id, "job-1")).rejects.toThrow(
      "NOT_RECOVERABLE",
    );
    await expect(store.rejectDispatch(scope, claim.id, "wrong-lease", "X")).rejects.toThrow();
    await expect(store.markDispatchUncertain(scope, claim.id, "wrong-lease")).rejects.toThrow();
    const unknown = await store.markDispatchUncertain(scope, claim.id, claim.leaseToken);
    expect(unknown.status).toBe("unknown");
    expect(await store.claimNextDispatch(scope, "p", "worker-2")).toBeNull();
    const bound = await store.bindRecoveredReceipt(scope, claim.id, "job-1");
    expect(bound.status).toBe("submitted");
    expect(bound.providerJobId).toBe("job-1");
    await expect(store.bindRecoveredReceipt(scope, claim.id, "job-2")).rejects.toThrow(
      "PROVIDER_RECEIPT_CONFLICT",
    );
    expect((await store.bindRecoveredReceipt(scope, claim.id, "job-1")).providerJobId).toBe(
      "job-1",
    );
    store.close();
  });

  it("refuses non-MP4, truncated and oversized downloads without creating artifact records", async () => {
    const manifest = parseRightsManifest(manifestText);
    const validated = validateRenderRequest(request(), manifest);
    const c = client({ downloadTimeoutMs: 1000 });
    const { store, intentId } = await seed(
      join(root, "p.sqlite"),
      renderRequestSha256(validated),
      c.instanceKey,
    );
    try {
      await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client: c,
        manifest,
        rightsRoot,
        workerId: "worker-1",
      });
      const receipt = await reconcileMoneyPrinterJob(
        store,
        scope,
        cmd("observe"),
        intentId,
        c.reader,
      );
      const uploadRoot = join(root, "uploads");
      const attempt = (id: string, maxBytes?: number) =>
        ingestMoneyPrinterArtifact(store, scope, cmd(id), intentId, c, {
          uploadRoot,
          artifactPaths: receipt.artifactPaths,
          ...(maxBytes ? { maxBytes } : {}),
        });
      fake.videoBody = Buffer.from("<html>not a video</html>");
      await expect(attempt("i1")).rejects.toThrow("ARTIFACT_NOT_MP4");
      fake.videoBody = MP4;
      fake.videoLength = MP4.length + 10;
      await expect(attempt("i2")).rejects.toThrow(/ARTIFACT_(LENGTH_MISMATCH|TRANSFER_FAILED)/);
      fake.videoLength = null;
      await expect(attempt("i3", 16)).rejects.toThrow("ARTIFACT_TOO_LARGE");
      const dir = join(uploadRoot, "tenant", "mpt-e");
      expect(await readdir(dir)).toEqual([]);
      expect(((await store.load(scope, "p")) ?? []).some((r) => r.kind === "artifact")).toBe(false);
      await expect(attempt("i4", 1024 * 1024 * 1024 + 1)).rejects.toThrow(ProviderContractError);
      const ok = await attempt("i5");
      expect(ok.verified).toBe(true);
    } finally {
      store.close();
    }
  });
});
