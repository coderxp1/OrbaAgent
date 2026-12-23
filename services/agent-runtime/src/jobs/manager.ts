import { randomUUID } from "node:crypto";
import type { JobRecord, JobStatus } from "@orbaagent/shared";
import {
  BackgroundJobStore,
  type BackgroundJobScope,
  type EnqueueJobInput,
} from "../durable/jobStore.js";

/** Executes one claimed background job in-process. Throwing fails the job. */
export type BackgroundJobExecutor = (
  job: JobRecord,
  signal: AbortSignal,
) => Promise<unknown> | unknown;

const DEFAULT_LEASE_MS = 5 * 60_000;

/**
 * Background job manager.
 *
 * Two layers:
 *
 * - The legacy in-memory record API (createJob / updateJob / getJob /
 *   listJobs / pauseJob / resumeJob / cancelJob) is unchanged; it tracks
 *   records for the lifetime of the process only.
 *
 * - The durable executor: when a BackgroundJobStore is attached
 *   (attachJobStore), jobs can be enqueued with an idempotency key, are
 *   claimed under a lease, executed in-process by a registered executor,
 *   and completed/failed with the outcome recorded in the journal, so job
 *   state survives restarts (see BackgroundJobStore for the interrupted
 *   semantics). Without a store, enqueue fails honestly with
 *   EXECUTOR_UNAVAILABLE instead of pretending to run work.
 *
 * There is deliberately no scheduler here: scheduleJob keeps refusing,
 * because no scheduling engine exists in this codebase.
 */
export class JobManager {
  private static instance: JobManager;
  private readonly jobs: Map<string, JobRecord> = new Map();
  private readonly runningTimers: Map<string, NodeJS.Timeout> = new Map();

  private store: BackgroundJobStore | undefined;
  private readonly executors = new Map<string, BackgroundJobExecutor>();
  private readonly inFlight = new Map<string, AbortController>();
  private draining = false;

  public static getInstance(): JobManager {
    if (!JobManager.instance) {
      JobManager.instance = new JobManager();
    }
    return JobManager.instance;
  }

  public static resetInstance(): void {
    JobManager.instance = new JobManager();
  }

  // ------------------------------------------------------------------
  // Durable executor
  // ------------------------------------------------------------------

  public attachJobStore(store: BackgroundJobStore): void {
    this.store = store;
  }

  public detachJobStore(): void {
    this.store = undefined;
  }

  public hasJobStore(): boolean {
    return this.store !== undefined;
  }

  public get jobStore(): BackgroundJobStore | undefined {
    return this.store;
  }

  /** Register the in-process executor for a job name (replaces any prior one). */
  public registerExecutor(name: string, executor: BackgroundJobExecutor): void {
    this.executors.set(name, executor);
  }

  public hasExecutor(name: string): boolean {
    return this.executors.has(name);
  }

  /**
   * Enqueue a durable background job and kick the in-process drain loop.
   * A duplicate idempotency key for the same tenant/user returns the
   * existing job rather than creating a second one.
   */
  public enqueueJob(
    input: EnqueueJobInput,
  ): { job: JobRecord; created: boolean } {
    if (!this.store) {
      throw new Error(
        "EXECUTOR_UNAVAILABLE: durable background job execution is not configured",
      );
    }
    const result = this.store.enqueue(input);
    if (result.created) void this.drainJobs();
    return result;
  }

  public getDurableJob(scope: BackgroundJobScope, jobId: string): JobRecord | undefined {
    return this.store?.getForOwner(scope, jobId);
  }

  public listDurableJobs(scope: BackgroundJobScope, statusFilter?: JobStatus): JobRecord[] {
    return this.store?.listForOwner(scope, statusFilter) ?? [];
  }

  public cancelDurableJob(scope: BackgroundJobScope, jobId: string): JobRecord | undefined {
    if (!this.store) return undefined;
    if (!this.store.getForOwner(scope, jobId)) return undefined;
    this.inFlight.get(jobId)?.abort();
    return this.store.cancel(jobId);
  }

  public pauseDurableJob(scope: BackgroundJobScope, jobId: string): JobRecord | undefined {
    if (!this.store) return undefined;
    if (!this.store.getForOwner(scope, jobId)) return undefined;
    return this.store.pause(jobId);
  }

  public resumeDurableJob(scope: BackgroundJobScope, jobId: string): JobRecord | undefined {
    if (!this.store) return undefined;
    if (!this.store.getForOwner(scope, jobId)) return undefined;
    const job = this.store.resume(jobId);
    if (job?.status === "QUEUED") void this.drainJobs();
    return job;
  }

  /**
   * Claim and execute queued jobs one at a time until none are claimable.
   * Safe to call concurrently; only one drain loop runs at a time.
   */
  public async drainJobs(): Promise<void> {
    if (!this.store || this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const job = this.store.claimNext(DEFAULT_LEASE_MS);
        if (!job) return;
        const executor = this.executors.get(job.name);
        if (!executor) {
          this.store.fail(
            job.id,
            `EXECUTOR_UNAVAILABLE: no executor is registered for job '${job.name}'`,
          );
          continue;
        }
        const controller = new AbortController();
        this.inFlight.set(job.id, controller);
        try {
          const result = await executor(job, controller.signal);
          // A cancellation recorded while the executor ran wins over the
          // executor's own outcome.
          if (this.store.get(job.id)?.status === "CANCELLED") continue;
          this.store.complete(job.id, result);
        } catch (err) {
          if (this.store.get(job.id)?.status === "CANCELLED") continue;
          this.store.fail(job.id, err instanceof Error ? err.message : String(err));
        } finally {
          this.inFlight.delete(job.id);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  // ------------------------------------------------------------------
  // Legacy in-memory record API (unchanged semantics)
  // ------------------------------------------------------------------

  public createJob(name: string, payload?: Record<string, unknown>): JobRecord {
    const id = `job_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const job: JobRecord = {
      id,
      name,
      status: "QUEUED",
      createdAt: now,
      updatedAt: now,
      progress: 0,
      payload,
    };
    this.jobs.set(id, job);
    return job;
  }

  public updateJob(
    id: string,
    updates: Partial<Omit<JobRecord, "id" | "createdAt">>,
  ): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;

    const updated: JobRecord = {
      ...job,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    this.jobs.set(id, updated);
    return updated;
  }

  public getJob(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  public listJobs(statusFilter?: JobStatus): JobRecord[] {
    const all = Array.from(this.jobs.values());
    if (statusFilter) {
      return all.filter((j) => j.status === statusFilter);
    }
    return all;
  }

  public pauseJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== "RUNNING") return false;
    this.updateJob(id, { status: "PAUSED" });
    return true;
  }

  public resumeJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== "PAUSED") return false;
    this.updateJob(id, { status: "RUNNING" });
    return true;
  }

  public cancelJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    const timer = this.runningTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.runningTimers.delete(id);
    }
    this.updateJob(id, { status: "CANCELLED" });
    return true;
  }

  public scheduleJob(
    _name: string,
    _delayMs: number,
    _payload?: Record<string, unknown>,
  ): JobRecord {
    throw new Error(
      "EXECUTOR_UNAVAILABLE: scheduling cannot claim execution without a real executor",
    );
  }

  public clearAll(): void {
    for (const timer of this.runningTimers.values()) {
      clearTimeout(timer);
    }
    this.runningTimers.clear();
    this.jobs.clear();
  }
}
