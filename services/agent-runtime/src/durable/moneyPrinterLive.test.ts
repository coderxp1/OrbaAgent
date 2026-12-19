/**
 * LIVE controlled integration test against the installed MoneyPrinterTurbo API.
 * Skipped unless MPT_LIVE=1. Reads the API key ONLY from the file named by MPT_API_KEY_FILE and
 * never prints, serializes or asserts on its value. Uses the rights-cleared assets from
 * infra/experiments/moneyprinterturbo/rights (MPT_RIGHTS_OUT). Never resubmits.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DurableRecord } from "@orbaagent/shared/durable-contracts";
import { filesystemStorageKey } from "@orbaagent/shared/durable-contracts";
import { describe, expect, it } from "vitest";
import {
  ACTION_ID,
  MoneyPrinterClient,
  TOOL_ID,
  ingestMoneyPrinterArtifact,
  parseRightsManifest,
  renderRequestSha256,
  submitMoneyPrinterDispatch,
  validateRenderRequest,
} from "./moneyPrinterProvider.js";
import { reconcileMoneyPrinterJob } from "./moneyPrinterReader.js";
import { SqliteProjectStore } from "./sqliteStore.js";

const LIVE = process.env.MPT_LIVE === "1";
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const scope = { tenantId: "orba-live", userId: "owner-1" };
const cmd = (id: string) => ({
  ...scope,
  projectId: "p",
  idempotencyKey: id,
  requestSha256: hash(Buffer.from(id)),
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
      title: "MPT live controlled test",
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
      requestedBy: "owner-1",
      expiresAt: Date.now() + 600000,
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

describe.skipIf(!LIVE)("MoneyPrinterTurbo LIVE controlled API integration", () => {
  it("submits once, persists the receipt, survives a store restart, polls, retrieves and verifies the artifact", async () => {
    const keyFile = process.env.MPT_API_KEY_FILE;
    if (!keyFile) throw new Error("MPT_API_KEY_FILE required");
    const apiKey = (await readFile(keyFile, "utf8")).trim();
    const baseUrl = process.env.MPT_BASE_URL ?? "http://127.0.0.1:8080";
    const rightsRoot = process.env.MPT_RIGHTS_OUT ?? "/home/orba-ai/orba-phase2/mpt-rights";
    const runRoot = process.env.MPT_LIVE_RUN_ROOT ?? "/home/orba-ai/orba-phase2/runtime/mpt-live";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const runDir = join(runRoot, stamp);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const uploadRoot = join(runDir, "uploads");
    const file = join(runDir, "store.sqlite");

    const manifest = parseRightsManifest(await readFile(join(rightsRoot, "RIGHTS.json"), "utf8"));
    const bgm = manifest.narration.find((n) => n.audioFile)?.audioFile;
    if (!bgm) throw new Error("manifest has no owned audio file");
    const validated = validateRenderRequest(
      {
        subject: "Orba live controlled API verification",
        script:
          "Synthetic verification render through the secured loopback API. Footage, audio and font are owned or OFL licensed.",
        footage: manifest.footage.map((f) => f.file),
        aspect: "9:16",
        clipDurationSeconds: 4,
        concatMode: "sequential",
        subtitles: false,
        fontFileName: "BeVietnamPro-Bold.ttf",
        voiceName: "no-voice",
        backgroundAudioFile: bgm,
        threads: 2,
      },
      manifest,
    );
    const client = new MoneyPrinterClient({
      baseUrl,
      apiKey,
      timeoutMs: 10000,
      downloadTimeoutMs: 120000,
    });
    expect(JSON.stringify(client)).not.toContain(apiKey);

    let { store, intentId } = await seed(file, renderRequestSha256(validated), client.instanceKey);
    const summary: Record<string, unknown> = { runDir, intentId };
    try {
      const outcome = await submitMoneyPrinterDispatch(store, scope, "p", validated, {
        client,
        manifest,
        rightsRoot,
        workerId: "live-worker",
      });
      summary.submitOutcome = outcome.outcome;
      expect(outcome.outcome).toBe("submitted");
      if (outcome.outcome !== "submitted") throw new Error("unreachable");
      summary.providerJobId = outcome.providerJobId;
      const dispatch = await store.getDispatch(scope, intentId);
      expect(dispatch.status).toBe("submitted");
      expect(dispatch.providerJobId).toBe(outcome.providerJobId);

      // Restart: only the SQLite receipt survives.
      store.close();
      store = SqliteProjectStore.openExisting(file, { scope, authorize: () => true });

      const deadline = Date.now() + 240000;
      let receipt = await reconcileMoneyPrinterJob(
        store,
        scope,
        cmd("observe-0"),
        intentId,
        client.reader,
      );
      let polls = 1;
      while (receipt.executionStatus === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5000));
        receipt = await reconcileMoneyPrinterJob(
          store,
          scope,
          cmd(`observe-${polls}`),
          intentId,
          client.reader,
        );
        polls += 1;
      }
      summary.polls = polls;
      summary.executionStatus = receipt.executionStatus;
      summary.artifactPaths = receipt.artifactPaths;
      expect(receipt.executionStatus).toBe("succeeded");

      const ingest = await ingestMoneyPrinterArtifact(
        store,
        scope,
        cmd("ingest"),
        intentId,
        client,
        {
          uploadRoot,
          artifactPaths: receipt.artifactPaths,
          completeTask: true,
        },
      );
      summary.ingest = ingest;
      expect(ingest.verified).toBe(true);

      const dir = join(uploadRoot, scope.tenantId, "mpt-e");
      const stored = await readFile(join(dir, "final-1.mp4"));
      expect(hash(stored)).toBe(ingest.sha256);
      expect(stored.length).toBe(ingest.bytes);
      expect((await stat(join(dir, "final-1.mp4"))).mode & 0o077).toBe(0);
      expect(await readdir(dir)).toEqual(["final-1.mp4"]);

      // Independent cross-check against the server's own file on this host.
      const serverFile = join(
        "/home/orba-ai/moneyprinterturbo/storage/tasks",
        outcome.providerJobId,
        "final-1.mp4",
      );
      const serverBytes = await readFile(serverFile);
      summary.serverSha256 = hash(serverBytes);
      expect(hash(serverBytes)).toBe(ingest.sha256);

      const key = filesystemStorageKey(scope.tenantId, "mpt-e", ["final-1.mp4"]);
      const owner = await store.findVerifiedArtifact(scope, key);
      expect(owner?.kind === "artifact" && owner.status).toBe("verified");
      const other = { tenantId: scope.tenantId, userId: "intruder" };
      const otherStore = SqliteProjectStore.openExisting(file, {
        scope: other,
        authorize: () => true,
      });
      try {
        expect(await otherStore.findVerifiedArtifact(other, key)).toBeNull();
      } finally {
        otherStore.close();
      }
      const records = (await store.load(scope, "p")) ?? [];
      summary.task = records.find((r) => r.id === "t")?.status;
      summary.verify = records.find((r) => r.id === "e.verify")?.status;
      expect(summary.task).toBe("completed");
      expect(summary.verify).toBe("succeeded");
      // Secrets must not be in durable data.
      const raw = await readFile(file);
      expect(raw.includes(Buffer.from(apiKey))).toBe(false);
      expect(JSON.stringify(records)).not.toContain(apiKey);
    } finally {
      store.close();
      console.log(`MPT_LIVE_SUMMARY ${JSON.stringify(summary)}`);
    }
  }, 300000);
});
