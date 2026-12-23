import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "@orbaagent/agent-runtime/durable-scheduler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BackgroundJobStore,
  getBackgroundJobStore,
  resetBackgroundJobStores,
} from "./jobs/store.js";
import {
  schedulerEnabled,
  schedulerIntervalMs,
  startSchedulerRunner,
  stopSchedulerRunner,
  tickSchedulerOnce,
} from "./scheduler-runner.js";

/**
 * Workstream 02: the F4 scheduler's host loop. The load-bearing
 * rules proven here against the real store and the real runner:
 * - the loop is opt-in (ORBA_SCHEDULER_ENABLED=1) and inert
 *   without a configured jobs journal;
 * - a due cloud occurrence materializes exactly one QUEUED job,
 *   claimable under claimNext, and re-ticking never duplicates
 *   it (occurrence idempotency);
 * - a device-required occurrence whose device is absent waits,
 *   is journaled missed past its grace window, and is NEVER
 *   rerouted into a cloud job.
 */

const scope = { tenantId: "tenant-sched", userId: "user-sched" };
const MIN = 60_000;
/** A minute-aligned instant, so "* * * * *" occurrences are exact. */
const T0 = 1_800_000_000_000;

let dir: string;
let store: BackgroundJobStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-scheduler-runner-"));
  store = BackgroundJobStore.open(join(dir, "jobs.db"));
});

afterEach(() => {
  stopSchedulerRunner();
  resetBackgroundJobStores();
  store.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("scheduler enable gate", () => {
  it("is disabled by default and only the exact value 1 enables it", () => {
    expect(schedulerEnabled("1")).toBe(true);
    expect(schedulerEnabled("true")).toBe(false);
    expect(schedulerEnabled("0")).toBe(false);
    expect(schedulerEnabled("")).toBe(false);
    expect(schedulerEnabled(undefined)).toBe(process.env.ORBA_SCHEDULER_ENABLED === "1");
  });

  it("clamps the tick interval into the design budget (at least every 30s)", () => {
    expect(schedulerIntervalMs(undefined)).toBe(30_000);
    expect(schedulerIntervalMs("50")).toBe(1_000);
    expect(schedulerIntervalMs("10000")).toBe(10_000);
    expect(schedulerIntervalMs("999999")).toBe(30_000);
    expect(schedulerIntervalMs("nonsense")).toBe(30_000);
  });

  it("does not start without a configured jobs journal", () => {
    Reflect.deleteProperty(process.env, "ORBA_JOBS_DB_FILE");
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_DB_FILE");
    expect(getBackgroundJobStore()).toBeUndefined();
    expect(startSchedulerRunner()).toBe(false);
  });
});

describe("tick materialization through the runner", () => {
  it("materializes a due cloud occurrence as a claimable QUEUED job, exactly once per occurrence", async () => {
    const scheduler = new Scheduler(store);
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "* * * * *",
      timezone: "UTC",
      jobKind: "nightly-report",
      startAfter: T0,
    });
    expect(schedule.nextRunAt).toBe(T0 + MIN);

    // Not yet due: nothing materializes.
    expect((await tickSchedulerOnce(scheduler, T0 + 30_000)).materialized).toHaveLength(0);

    // Due: exactly one QUEUED job, carrying the scheduler provenance.
    const first = await tickSchedulerOnce(scheduler, T0 + MIN + 1_000);
    expect(first.materialized).toHaveLength(1);
    expect(first.materialized[0].status).toBe("QUEUED");
    const jobs = store.listJobsForSchedule(schedule.id);
    expect(jobs).toHaveLength(1);

    // The materialized job is claimable under the existing claimNext
    // lease semantics (this is what "becomes a claimable job" means).
    const claimed = store.claimNext(60_000);
    expect(claimed?.id).toBe(jobs[0].id);
    expect(claimed?.status).toBe("RUNNING");

    // Re-ticking the same instant creates nothing (occurrence
    // idempotency, sched:{id}:{epoch}); the next minute creates
    // exactly one more.
    expect((await tickSchedulerOnce(scheduler, T0 + MIN + 1_000)).materialized).toHaveLength(0);
    expect((await tickSchedulerOnce(scheduler, T0 + 2 * MIN + 1_000)).materialized).toHaveLength(1);
    expect(store.listJobsForSchedule(schedule.id)).toHaveLength(2);
  });

  it("never reroutes a device-required occurrence to cloud: it waits, then is journaled missed", async () => {
    // No presence probe wired — the fail-closed default: the
    // device is never present.
    const scheduler = new Scheduler(store);
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "* * * * *",
      timezone: "UTC",
      jobKind: "desktop-sweep",
      location: "device:browser",
      deviceId: "device-1",
      deviceGraceMs: 2 * MIN,
      startAfter: T0,
    });

    // Inside the grace window: waiting, and zero jobs of any kind.
    const waiting = await tickSchedulerOnce(scheduler, T0 + MIN + 1_000);
    expect(waiting.materialized).toHaveLength(0);
    expect(waiting.waiting).toEqual([{ scheduleId: schedule.id, occurrenceEpoch: T0 + MIN }]);
    expect(store.listForOwner(scope)).toHaveLength(0);
    expect(store.claimNext(60_000)).toBeUndefined();

    // Past grace: journaled missed, still zero jobs — the
    // occurrence was never materialized anywhere, cloud included.
    const missed = await tickSchedulerOnce(scheduler, T0 + MIN + 2 * MIN + 1_000);
    expect(missed.missed).toHaveLength(1);
    expect(missed.missed[0].reason).toBe("device_absent_beyond_grace");
    expect(store.listMissedOccurrences(schedule.id)).toHaveLength(1);
    expect(store.listForOwner(scope)).toHaveLength(0);
    expect(store.claimNext(60_000)).toBeUndefined();
  });

  it("the started loop ticks on its interval and stops cleanly", async () => {
    const scheduler = new Scheduler(store);
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "* * * * *",
      timezone: "UTC",
      jobKind: "loop-check",
      startAfter: Date.now() - MIN - 1_000,
    });
    expect(startSchedulerRunner({ store, scheduler, intervalMs: 25, firstDelayMs: 0 })).toBe(true);
    // Idempotent: a second start is a no-op success.
    expect(startSchedulerRunner({ store, scheduler, intervalMs: 25, firstDelayMs: 0 })).toBe(true);
    await vi.waitFor(() => expect(store.listJobsForSchedule(schedule.id)).toHaveLength(1), {
      timeout: 5_000,
    });
    stopSchedulerRunner();
    // No duplicates appear after stopping (the next occurrence is
    // a minute out; idempotency would cap it at one regardless).
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(store.listJobsForSchedule(schedule.id)).toHaveLength(1);
  });
});

describe("instrumentation gate", () => {
  it("register() runs the loop only when ORBA_SCHEDULER_ENABLED=1", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const file = join(dir, "wired-jobs.db");
    vi.stubEnv("ORBA_JOBS_DB_FILE", file);
    const wired = getBackgroundJobStore();
    expect(wired).toBeDefined();
    const scheduler = new Scheduler(wired!);
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "* * * * *",
      timezone: "UTC",
      jobKind: "gate-check",
      startAfter: Date.now() - MIN - 1_000,
    });
    const { register } = await import("../instrumentation.js");

    // Default (unset): the loop never starts, nothing materializes.
    await register();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(wired!.listJobsForSchedule(schedule.id)).toHaveLength(0);

    // Enabled: the loop starts and the due occurrence materializes.
    vi.stubEnv("ORBA_SCHEDULER_ENABLED", "1");
    vi.stubEnv("ORBA_SCHEDULER_INTERVAL_MS", "1000");
    await register();
    await vi.waitFor(() => expect(wired!.listJobsForSchedule(schedule.id)).toHaveLength(1), {
      timeout: 5_000,
    });
    stopSchedulerRunner();
  });
});
