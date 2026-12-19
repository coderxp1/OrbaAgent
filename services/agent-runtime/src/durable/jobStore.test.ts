import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JobRecord } from "@orbaagent/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobManager } from "../jobs/manager.js";
import { BackgroundJobTool } from "../tools/jobManager.js";
import type { ToolExecutionContext } from "../tools/base.js";
import { BackgroundJobStore } from "./jobStore.js";

const scope = { tenantId: "t-jobs", userId: "u-jobs" };
const context: ToolExecutionContext = {
  workspaceDir: os.tmpdir(),
  tenantId: scope.tenantId,
  userId: scope.userId,
  agentRunId: "run-jobs",
};

async function waitForStatus(
  manager: JobManager,
  jobId: string,
  status: JobRecord["status"],
): Promise<JobRecord> {
  for (let i = 0; i < 200; i++) {
    const job = manager.getDurableJob(scope, jobId);
    if (job?.status === status) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Job ${jobId} did not reach ${status}`);
}

describe("BackgroundJobStore durable jobs", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "orba-job-store-"));
    file = path.join(dir, "jobs.sqlite");
    JobManager.resetInstance();
  });

  afterEach(async () => {
    JobManager.resetInstance();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("enqueues, executes in-process and records the result; a duplicate enqueue returns the same job", async () => {
    const store = BackgroundJobStore.open(file, { serverInstance: "first" });
    const manager = JobManager.getInstance();
    manager.attachJobStore(store);
    manager.registerExecutor("echo", async (job) => ({ echoed: job.payload }));

    const { job, created } = manager.enqueueJob({
      ...scope,
      name: "echo",
      payload: { hello: "world" },
      idempotencyKey: "echo-1",
    });
    expect(created).toBe(true);
    expect(job.status).toBe("QUEUED");

    const duplicate = manager.enqueueJob({
      ...scope,
      name: "echo",
      payload: { hello: "world" },
      idempotencyKey: "echo-1",
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.job.id).toBe(job.id);
    expect(manager.listDurableJobs(scope)).toHaveLength(1);

    const completed = await waitForStatus(manager, job.id, "COMPLETED");
    expect(completed.result).toEqual({ echoed: { hello: "world" } });
    expect(completed.progress).toBe(100);
    store.close();
  });

  it("job_manager reports real recorded state instead of 'not implemented'", async () => {
    const store = BackgroundJobStore.open(file, { serverInstance: "first" });
    const manager = JobManager.getInstance();
    manager.attachJobStore(store);
    manager.registerExecutor("echo", async () => "done");
    const tool = new BackgroundJobTool();

    const started = await tool.execute(
      { action: "start", name: "echo", idempotencyKey: "tool-1" },
      context,
    );
    expect(started.success).toBe(true);
    const jobId = (started.metadata?.job as JobRecord).id;

    await waitForStatus(manager, jobId, "COMPLETED");
    const status = await tool.execute({ action: "status", jobId }, context);
    expect(status.success).toBe(true);
    expect(status.output).toContain("COMPLETED");
    expect(status.output).toContain("done");

    const list = await tool.execute({ action: "list" }, context);
    expect(list.success).toBe(true);
    expect(list.output).toContain(jobId);

    const missing = await tool.execute({ action: "status", jobId: "job_nope" }, context);
    expect(missing.success).toBe(false);
    expect(missing.output).toBe("");

    const scheduled = await tool.execute({ action: "schedule", name: "echo" }, context);
    expect(scheduled.success).toBe(false);
    expect(scheduled.error).toContain("EXECUTOR_UNAVAILABLE");
    store.close();
  });

  it("fails a job whose name has no registered executor, with the reason recorded", async () => {
    const store = BackgroundJobStore.open(file, { serverInstance: "first" });
    const manager = JobManager.getInstance();
    manager.attachJobStore(store);
    const { job } = manager.enqueueJob({ ...scope, name: "missing-executor" });
    const failed = await waitForStatus(manager, job.id, "FAILED");
    expect(failed.error).toContain("EXECUTOR_UNAVAILABLE");
    store.close();
  });

  it("marks a job left RUNNING by a dead process as interrupted (FAILED) on reopen, never re-executed", async () => {
    let store = BackgroundJobStore.open(file, { serverInstance: "first" });
    const { job } = store.enqueue({ ...scope, name: "echo" });
    const claimed = store.claimNext(60_000);
    expect(claimed?.id).toBe(job.id);
    expect(claimed?.status).toBe("RUNNING");
    store.close();

    store = BackgroundJobStore.open(file, { serverInstance: "second" });
    const after = store.get(job.id);
    expect(after?.status).toBe("FAILED");
    expect(after?.error).toContain("interrupted");
    store.close();
  });

  it("refuses to enqueue without a configured store", () => {
    const manager = JobManager.getInstance();
    expect(() => manager.enqueueJob({ ...scope, name: "echo" })).toThrow("EXECUTOR_UNAVAILABLE");
  });
});
