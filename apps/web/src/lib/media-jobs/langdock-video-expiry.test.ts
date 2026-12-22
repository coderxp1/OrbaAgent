import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import {
  UNCONFIRMED_SUBMISSION_EXPIRY_MS,
  prepareLangdockVideo,
  reconcileLangdockVideo,
} from "./langdock-video";
import { reconcileOpenLangdockVideoJobs } from "./langdock-video-reconciler";
import type { AskVideoStatusAgent } from "./langdock-video-status";

/**
 * Regression coverage for the untrackable-submission strand: a Langdock
 * submission whose transport failed left the job `running` with no
 * provider session or video ID. No receipt can ever be recorded for it
 * and no status read is possible, so before this fix it stayed
 * non-terminal forever and follow-ups reported it as still rendering.
 */

const owner = { tenantId: "tenant-a", userId: "owner" };

let directory: string;
let now: number;
let clock: ReturnType<typeof vi.spyOn>;

function openStore(serverInstance = "web-1") {
  return MediaJobStore.open(join(directory, "jobs.sqlite"), { serverInstance });
}

function prepareNoReceiptJob(store: MediaJobStore, toolCallId = "call-1") {
  return prepareLangdockVideo(store, {
    ...owner,
    traceId: "trace-expiry",
    toolCallId,
    arguments: { prompt: "Vertical video" },
  });
}

describe("Langdock unconfirmed submission expiry", () => {
  afterEach(() => {
    clock?.mockRestore();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function setup() {
    directory = mkdtempSync(join(tmpdir(), "orba-langdock-expiry-"));
    now = 1_700_000_000_000;
    clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  }

  it("leaves a recent no-receipt job running and never calls the status readers", async () => {
    setup();
    const store = openStore();
    try {
      const job = prepareNoReceiptJob(store);
      const readStatus = vi.fn(async (jobId: string) => ({ jobId, state: "running" as const }));
      const readSession = vi.fn(async (sessionId: string) => ({
        sessionId,
        state: "pending" as const,
      }));
      now += UNCONFIRMED_SUBMISSION_EXPIRY_MS - 1;
      const after = await reconcileLangdockVideo(store, owner, job.jobId, readStatus, readSession);
      expect(after).toMatchObject({ status: "running", errorCode: null });
      expect(readStatus).not.toHaveBeenCalled();
      expect(readSession).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("fails a no-receipt job once the window passes, with exactly one audit event", async () => {
    setup();
    const store = openStore();
    try {
      const job = prepareNoReceiptJob(store);
      const readStatus = vi.fn(async (jobId: string) => ({ jobId, state: "running" as const }));
      now += UNCONFIRMED_SUBMISSION_EXPIRY_MS + 1;
      const failed = await reconcileLangdockVideo(store, owner, job.jobId, readStatus);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "SUBMISSION_UNCONFIRMED",
      });
      expect(failed?.errorMessage).toContain("never confirmed");
      expect(readStatus).not.toHaveBeenCalled();
      const events = store
        .listJobEvents(job.jobId)
        .filter((event) => event.eventType === "failed");
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toMatchObject({
        errorCode: "SUBMISSION_UNCONFIRMED",
        source: "expiry",
      });

      // A later reconcile observes the terminal state; it does not
      // re-fail the job or duplicate the audit event.
      const again = await reconcileLangdockVideo(store, owner, job.jobId, readStatus);
      expect(again).toMatchObject({ status: "failed", errorCode: "SUBMISSION_UNCONFIRMED" });
      expect(
        store.listJobEvents(job.jobId).filter((event) => event.eventType === "failed"),
      ).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("does not expire a job that gained a session ID inside the window", async () => {
    setup();
    const store = openStore();
    try {
      const job = prepareNoReceiptJob(store);
      now += 60_000;
      expect(store.recordLangdockVideoSession(owner, job.jobId, "session-1")).toBe(true);
      now += UNCONFIRMED_SUBMISSION_EXPIRY_MS + 1;
      const readStatus = vi.fn(async (jobId: string) => ({ jobId, state: "running" as const }));
      const readSession = vi.fn(async (sessionId: string) => ({
        sessionId,
        state: "pending" as const,
      }));
      const after = await reconcileLangdockVideo(store, owner, job.jobId, readStatus, readSession);
      expect(after).toMatchObject({ status: "running", providerSessionId: "session-1" });
      expect(readSession).toHaveBeenCalledExactlyOnceWith("session-1");
    } finally {
      store.close();
    }
  });

  it("the background sweep closes a stale no-receipt job from a previous instance without any provider read", async () => {
    setup();
    const first = openStore("web-old");
    const job = prepareNoReceiptJob(first);
    first.close();

    now += UNCONFIRMED_SUBMISSION_EXPIRY_MS + 1;
    const restarted = openStore("web-new");
    try {
      expect(restarted.get(job.jobId)?.status).toBe("interrupted");
      const ask = vi.fn<AskVideoStatusAgent>(async () => ({
        isError: false,
        text: "{}",
      }));
      const result = await reconcileOpenLangdockVideoJobs(restarted, { ask });
      expect(result).toMatchObject({ scanned: 1, failed: 1, completed: 0, errors: 0 });
      expect(ask).not.toHaveBeenCalled();
      expect(restarted.get(job.jobId)).toMatchObject({
        status: "failed",
        errorCode: "SUBMISSION_UNCONFIRMED",
      });
    } finally {
      restarted.close();
    }
  });
});
