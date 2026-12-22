import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import {
  UNDELIVERED_JOB_EXPIRY_MS,
  reconcileRecoverableJob,
  serializeMediaJob,
} from "./recovery";

/**
 * Regression coverage for the undelivered-worker-job strand: when the
 * web process that owned a media tool call died and the worker never
 * delivered, the job sat in `interrupted` with no artifact forever —
 * no transition could ever move it, and it reported as in progress.
 * A late delivery must still rescue the job at any point before the
 * expiry window closes it.
 */

const scope = { tenantId: "tenant-a", userId: "alice" };

let directory: string;
let now: number;
let clock: ReturnType<typeof vi.spyOn>;

function setup() {
  directory = mkdtempSync(join(tmpdir(), "orba-media-recovery-"));
  now = 1_700_000_000_000;
  clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.stubEnv("ORBA_UPLOAD_DIR", join(directory, "uploads"));
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "false");
}

afterEach(() => {
  clock?.mockRestore();
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

function openStore(serverInstance: string) {
  return MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance });
}

function createWorkerImageJob(store: MediaJobStore) {
  return store.create({
    ...scope,
    traceId: "trace-recovery",
    toolCallId: "call-1",
    toolName: "media_image_generate",
    arguments: { prompt: "a lighthouse at dawn" },
  });
}

/** Create a job under one instance, then reopen under another (restart). */
function interruptedWorkerJob() {
  const first = openStore("web-1");
  const job = createWorkerImageJob(first);
  first.close();
  const restarted = openStore("web-2");
  const interrupted = restarted.get(job.jobId);
  expect(interrupted?.status).toBe("interrupted");
  return { store: restarted, job: interrupted! };
}

describe("reconcileRecoverableJob undelivered expiry", () => {
  it("leaves a recently interrupted job with no delivery untouched", async () => {
    setup();
    const { store, job } = interruptedWorkerJob();
    try {
      now += UNDELIVERED_JOB_EXPIRY_MS - 1;
      const after = await reconcileRecoverableJob(store, job, scope);
      expect(after).toMatchObject({ status: "interrupted", errorCode: null });
      expect(store.get(job.jobId)?.status).toBe("interrupted");
    } finally {
      store.close();
    }
  });

  it("fails an interrupted job whose delivery never arrives once the window passes", async () => {
    setup();
    const { store, job } = interruptedWorkerJob();
    try {
      now += UNDELIVERED_JOB_EXPIRY_MS + 1;
      const failed = await reconcileRecoverableJob(store, job, scope);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "DELIVERY_NEVER_ARRIVED",
      });
      expect(serializeMediaJob(failed)).toMatchObject({
        terminal: true,
        error: { code: "DELIVERY_NEVER_ARRIVED" },
      });
      // Terminal is stable: later reconciles observe, never rewrite.
      const again = await reconcileRecoverableJob(store, failed, scope);
      expect(again).toMatchObject({ status: "failed", errorCode: "DELIVERY_NEVER_ARRIVED" });
    } finally {
      store.close();
    }
  });

  it("a delivery that arrives before the window still recovers the job past it", async () => {
    setup();
    const { store, job } = interruptedWorkerJob();
    try {
      const bytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
      const bundleDir = join(directory, "uploads", scope.tenantId, "bundle-1");
      mkdirSync(bundleDir, { recursive: true });
      writeFileSync(join(bundleDir, "img.png"), bytes);
      const url = `/api/artifacts/${scope.tenantId}/bundle-1/img.png`;
      const linked = store.linkDelivered({
        tenantId: scope.tenantId,
        kind: "image",
        workerJobId: "worker-1",
        artifact: {
          url,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
          mediaType: "image/png",
        },
      });
      expect(linked).toMatchObject({ jobId: job.jobId, status: "delivered" });

      now += UNDELIVERED_JOB_EXPIRY_MS + 1;
      const recovered = await reconcileRecoverableJob(store, linked!, scope);
      expect(recovered).toMatchObject({ status: "completed", errorCode: null });
      expect(recovered.artifact?.url).toBe(url);
    } finally {
      store.close();
    }
  });

  it("never expires another scope's job", async () => {
    setup();
    const { store, job } = interruptedWorkerJob();
    try {
      now += UNDELIVERED_JOB_EXPIRY_MS + 1;
      const after = await reconcileRecoverableJob(
        store,
        job,
        { tenantId: scope.tenantId, userId: "mallory" },
      );
      expect(after.status).toBe("interrupted");
      expect(store.get(job.jobId)?.status).toBe("interrupted");
    } finally {
      store.close();
    }
  });
});
