import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextCronOccurrence, parseCron, zonedWallToUtc } from "./cron.js";
import { BackgroundJobStore } from "./jobStore.js";
import { Scheduler } from "./scheduler.js";

/**
 * Core engine F4 (CORE-ENGINE-DESIGN.md §4): the scheduler as a
 * materializer over BackgroundJobStore. The load-bearing rules:
 * - one job per occurrence, idempotency-keyed
 *   `sched:{id}:{occurrenceEpoch}`, across restarts and repeated
 *   ticks (§4.2);
 * - missed occurrences follow the schedule's policy: `skip`
 *   journals and drops them, `catch_up_once` materializes
 *   exactly one — the latest — and never replays a window (§4.3);
 * - cron is evaluated as wall-clock in the schedule's IANA
 *   timezone, across DST transitions;
 * - a device-required occurrence is never rerouted to cloud: it
 *   waits for its device within the grace window, then is
 *   marked missed (§4.4).
 */

const scope = { tenantId: "t-sched", userId: "u-sched" };
const MIN = 60_000;
const HOUR = 60 * MIN;

let dir: string;
let dbFile: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "orba-scheduler-"));
  dbFile = path.join(dir, "jobs.sqlite");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function openStore(instance = "sched-test"): BackgroundJobStore {
  return BackgroundJobStore.open(dbFile, { serverInstance: instance });
}

describe("cron evaluation in an IANA timezone", () => {
  it("computes the next occurrence in the schedule's timezone, not UTC", () => {
    const cron = parseCron("0 9 * * *");
    // 2026-01-15 00:00 UTC is 2026-01-14 19:00 in New York: the
    // next 09:00 wall occurrence is 2026-01-15 09:00 EST = 14:00 UTC.
    const after = Date.UTC(2026, 0, 15, 0, 0);
    expect(nextCronOccurrence(cron, "America/New_York", after)).toBe(Date.UTC(2026, 0, 15, 14, 0));
    // The same instant in Tokyo: next 09:00 JST is 2026-01-16 09:00 = 2026-01-16 00:00 UTC.
    expect(nextCronOccurrence(cron, "Asia/Tokyo", after)).toBe(Date.UTC(2026, 0, 16, 0, 0));
  });

  it("skips a wall time that does not exist on the spring-forward day", () => {
    // 2026-03-08: America/New_York springs forward; 02:30 never occurs.
    const cron = parseCron("30 2 * * *");
    const after = Date.UTC(2026, 2, 7, 12, 0); // Mar 7, 07:00 EST
    // Mar 8's 02:30 is skipped; the occurrence lands Mar 9 02:30 EDT = 06:30 UTC.
    expect(nextCronOccurrence(cron, "America/New_York", after)).toBe(Date.UTC(2026, 2, 9, 6, 30));
    expect(
      zonedWallToUtc({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, "America/New_York"),
    ).toBeNull();
  });

  it("fires an ambiguous fall-back wall time exactly once, at its first instant", () => {
    // 2026-11-01: 01:30 occurs twice (EDT then EST). The first
    // instant is 05:30 UTC; asking again from there must move to
    // the NEXT DAY, not return the second 01:30 (06:30 UTC).
    const cron = parseCron("30 1 * * *");
    const after = Date.UTC(2026, 9, 31, 12, 0);
    const first = nextCronOccurrence(cron, "America/New_York", after);
    expect(first).toBe(Date.UTC(2026, 10, 1, 5, 30));
    expect(nextCronOccurrence(cron, "America/New_York", first!)).toBe(Date.UTC(2026, 10, 2, 6, 30));
  });

  it("rejects invalid cron expressions and timezones at creation", async () => {
    const store = openStore();
    const scheduler = new Scheduler(store);
    expect(() => scheduler.createSchedule({ ...scope, cron: "61 * * * *", jobKind: "k" })).toThrow(
      /out of range/,
    );
    expect(() =>
      scheduler.createSchedule({
        ...scope,
        cron: "0 9 * * *",
        timezone: "Not/AZone",
        jobKind: "k",
      }),
    ).toThrow(/invalid IANA timezone/);
    expect(() =>
      scheduler.createSchedule({
        ...scope,
        cron: "0 9 * * *",
        location: "device:desktop",
        jobKind: "k",
      }),
    ).toThrow(/requires a deviceId/);
    store.close();
  });
});

describe("scheduler materialization", () => {
  it("materializes one job per occurrence, idempotently across a simulated restart", async () => {
    const t0 = Date.UTC(2026, 0, 15, 12, 0); // a Thursday
    let store = openStore("instance-a");
    let scheduler = new Scheduler(store, { misfireThresholdMs: 24 * HOUR });
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "0 * * * *", // hourly, on the hour, UTC
      jobKind: "hourly_report",
      payload: { kind: "report" },
      startAfter: t0,
    });
    expect(schedule.nextRunAt).toBe(t0 + HOUR);

    const first = await scheduler.tick(t0 + HOUR + 1000);
    expect(first.materialized).toHaveLength(1);
    expect(first.materialized[0].name).toBe("hourly_report");
    expect(first.materialized[0].status).toBe("QUEUED");
    store.close();

    // Simulated restart: a new store instance over the same file
    // replays the same tick — and a later tick — without ever
    // duplicating the occurrence.
    store = openStore("instance-b");
    scheduler = new Scheduler(store, { misfireThresholdMs: 24 * HOUR });
    const replay = await scheduler.tick(t0 + HOUR + 1000);
    expect(replay.materialized).toHaveLength(0);
    const second = await scheduler.tick(t0 + 2 * HOUR + 1000);
    expect(second.materialized).toHaveLength(1);

    const jobs = store.listJobsForSchedule(schedule.id);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.payload)).toEqual([{ kind: "report" }, { kind: "report" }]);
    store.close();
  });

  it("skip policy journals every missed occurrence and fires none of them", async () => {
    const t0 = Date.UTC(2026, 0, 15, 12, 0);
    const store = openStore();
    const scheduler = new Scheduler(store, { misfireThresholdMs: 30 * MIN });
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "0 * * * *",
      jobKind: "hourly_report",
      missedPolicy: "skip",
      startAfter: t0,
    });
    // The materializer slept through the 13:00, 14:00 and 15:00
    // occurrences and wakes at 15:45 (all beyond the threshold).
    const result = await scheduler.tick(t0 + 3 * HOUR + 45 * MIN);
    expect(result.materialized).toHaveLength(0);
    expect(result.missed.map((entry) => entry.occurrenceEpoch)).toEqual([
      t0 + HOUR,
      t0 + 2 * HOUR,
      t0 + 3 * HOUR,
    ]);
    expect(store.listMissedOccurrences(schedule.id)).toHaveLength(3);
    expect(store.listJobsForSchedule(schedule.id)).toHaveLength(0);
    expect(store.getSchedule(schedule.id)?.nextRunAt).toBe(t0 + 4 * HOUR);
    // A repeated tick journals nothing twice.
    const replay = await scheduler.tick(t0 + 3 * HOUR + 45 * MIN);
    expect(replay.missed).toHaveLength(0);
    store.close();
  });

  it("catch_up_once materializes exactly one job for a missed window — the latest occurrence", async () => {
    const t0 = Date.UTC(2026, 0, 15, 12, 0);
    const store = openStore();
    const scheduler = new Scheduler(store, { misfireThresholdMs: 30 * MIN });
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "0 * * * *",
      jobKind: "daily_publish",
      missedPolicy: "catch_up_once",
      startAfter: t0,
    });
    const result = await scheduler.tick(t0 + 3 * HOUR + 45 * MIN);
    expect(result.materialized).toHaveLength(1);
    expect(result.missed.map((entry) => entry.occurrenceEpoch)).toEqual([t0 + HOUR, t0 + 2 * HOUR]);
    const jobs = store.listJobsForSchedule(schedule.id);
    expect(jobs).toHaveLength(1);
    // The single catch-up job carries the LATEST missed
    // occurrence's epoch (15:00), proven by its idempotency
    // identity: a second tick creates nothing more.
    const replay = await scheduler.tick(t0 + 3 * HOUR + 45 * MIN);
    expect(replay.materialized).toHaveLength(0);
    expect(store.listJobsForSchedule(schedule.id)).toHaveLength(1);
    expect(store.getSchedule(schedule.id)?.nextRunAt).toBe(t0 + 4 * HOUR);
    store.close();
  });
});

describe("device-required schedules (location is a security property)", () => {
  it("marks an occurrence missed after the grace window when the device never appears — and creates no cloud job", async () => {
    const t0 = Date.UTC(2026, 0, 15, 12, 0);
    const store = openStore();
    const scheduler = new Scheduler(store, { devicePresence: () => false });
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "0 * * * *",
      jobKind: "browser_publish",
      location: "device:browser",
      deviceId: "device-1",
      deviceGraceMs: 30 * MIN,
      startAfter: t0,
    });
    // Occurrence matures at 13:00 with the device absent: it waits.
    const waiting = await scheduler.tick(t0 + HOUR + 10 * MIN);
    expect(waiting.materialized).toHaveLength(0);
    expect(waiting.waiting).toEqual([{ scheduleId: schedule.id, occurrenceEpoch: t0 + HOUR }]);
    // Grace elapses with the device still absent: marked missed.
    const missed = await scheduler.tick(t0 + HOUR + 31 * MIN);
    expect(missed.missed.map((entry) => entry.occurrenceEpoch)).toEqual([t0 + HOUR]);
    expect(missed.missed[0].reason).toBe("device_absent_beyond_grace");
    // No job of any kind was created — above all, no QUEUED cloud
    // job the ordinary worker loop could claim.
    expect(store.listJobsForSchedule(schedule.id)).toHaveLength(0);
    expect(store.listForOwner(scope)).toHaveLength(0);
    store.close();
  });

  it("materializes a WAITING device job when the device is present, and only then", async () => {
    const t0 = Date.UTC(2026, 0, 15, 12, 0);
    const store = openStore();
    let present = false;
    const scheduler = new Scheduler(store, { devicePresence: () => present });
    const schedule = scheduler.createSchedule({
      ...scope,
      cron: "0 * * * *",
      jobKind: "browser_publish",
      location: "device:browser",
      deviceId: "device-1",
      deviceGraceMs: 30 * MIN,
      startAfter: t0,
    });
    await scheduler.tick(t0 + HOUR + 10 * MIN); // absent: waits
    present = true;
    const result = await scheduler.tick(t0 + HOUR + 20 * MIN); // appears inside grace
    expect(result.materialized).toHaveLength(1);
    expect(result.materialized[0].status).toBe("WAITING");
    // A WAITING job is not claimable by the cloud worker loop.
    expect(store.claimNext(60_000)).toBeUndefined();
    store.close();
  });
});
