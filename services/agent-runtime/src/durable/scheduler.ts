import type { JobRecord } from "@orbaagent/shared";
import {
  assertValidTimezone,
  cronOccurrencesBetween,
  nextCronOccurrence,
  parseCron,
  type CronSchedule,
} from "./cron.js";
import {
  BackgroundJobStore,
  type MissedOccurrenceRecord,
  type ScheduleRecord,
} from "./jobStore.js";

/**
 * The F4 scheduler: a materializer over BackgroundJobStore
 * (CORE-ENGINE-DESIGN.md §4). It owns recurrence — cron in an
 * IANA timezone, missed-run policy, and the cloud/device
 * location boundary — and nothing else: execution remains the
 * job store's worker loop (cloud jobs) or the device channels
 * (device jobs, materialized WAITING). It is deliberately not a
 * daemon in this slice: `tick()` is the unit of work a host loop
 * calls on an interval (design: ≤ 30 s), and every tick is safe
 * to repeat — occurrence materialization is idempotency-keyed
 * (`sched:{scheduleId}:{occurrenceEpoch}`) and committed in the
 * same transaction as the schedule advance.
 *
 * Location is a security property, not a routing hint (§4.4): a
 * device-required occurrence whose device is absent waits out
 * its grace window and is then marked missed. It is NEVER
 * rerouted to a cloud method.
 */

export interface SchedulerOptions {
  /** Presence probe for device-required schedules. Absent probe
   *  means "no device is ever present" — device occurrences wait
   *  and miss, they never fall back to cloud. */
  devicePresence?: (deviceId: string) => boolean | Promise<boolean>;
  /** How late an occurrence may fire and still count as on
   *  time. Older occurrences are "missed" and fall under the
   *  schedule's missed policy. Default 5 minutes: far above the
   *  30 s tick interval, far below any human-scale schedule. */
  misfireThresholdMs?: number;
  now?: () => number;
}

export interface ScheduleTickResult {
  materialized: JobRecord[];
  missed: MissedOccurrenceRecord[];
  /** Device occurrences currently inside their grace window. */
  waiting: { scheduleId: string; occurrenceEpoch: number }[];
}

const DEFAULT_MISFIRE_THRESHOLD_MS = 5 * 60_000;
/** next_run_at sentinel when a cron has no future occurrence. */
const NO_FUTURE_OCCURRENCE = 8_640_000_000_000_000;

export type CreateScheduleRequest = {
  tenantId: string;
  userId: string;
  cron: string;
  timezone?: string;
  jobKind: string;
  payload?: Record<string, unknown>;
  payloadRef?: string;
  location?: ScheduleRecord["location"];
  deviceId?: string;
  missedPolicy?: ScheduleRecord["missedPolicy"];
  deviceGraceMs?: number;
  enabled?: boolean;
  /** Compute the first occurrence after this instant (defaults
   *  to the scheduler's clock). */
  startAfter?: number;
};

export class Scheduler {
  private readonly store: BackgroundJobStore;
  private readonly options: SchedulerOptions;
  private readonly parsedCrons = new Map<string, CronSchedule>();

  constructor(store: BackgroundJobStore, options: SchedulerOptions = {}) {
    this.store = store;
    this.options = options;
  }

  private parse(expression: string): CronSchedule {
    let parsed = this.parsedCrons.get(expression);
    if (!parsed) {
      parsed = parseCron(expression);
      this.parsedCrons.set(expression, parsed);
    }
    return parsed;
  }

  /**
   * Create a schedule. The cron and timezone are validated here
   * (an invalid schedule is refused, never stored), a device
   * location requires a device id, and the first occurrence is
   * computed in the schedule's timezone.
   */
  createSchedule(request: CreateScheduleRequest): ScheduleRecord {
    const timezone = request.timezone ?? "UTC";
    assertValidTimezone(timezone);
    const parsed = this.parse(request.cron);
    const location = request.location ?? "cloud";
    if (location !== "cloud" && !request.deviceId) {
      throw new Error(`schedule location ${location} requires a deviceId`);
    }
    const startAfter = request.startAfter ?? this.options.now?.() ?? Date.now();
    const nextRunAt = nextCronOccurrence(parsed, timezone, startAfter);
    if (nextRunAt === null) {
      throw new Error(`cron "${request.cron}" has no occurrence within five years`);
    }
    return this.store.createSchedule({
      tenantId: request.tenantId,
      userId: request.userId,
      cron: request.cron,
      timezone,
      jobKind: request.jobKind,
      payload: request.payload,
      payloadRef: request.payloadRef,
      location,
      deviceId: request.deviceId,
      missedPolicy: request.missedPolicy,
      deviceGraceMs: request.deviceGraceMs,
      enabled: request.enabled,
      nextRunAt,
    });
  }

  /** One materialization pass over every enabled schedule. */
  async tick(nowMs?: number): Promise<ScheduleTickResult> {
    const now = nowMs ?? this.options.now?.() ?? Date.now();
    const result: ScheduleTickResult = { materialized: [], missed: [], waiting: [] };
    for (const schedule of this.store.listEnabledSchedules()) {
      if (schedule.location === "cloud") {
        this.tickCloud(schedule, now, result);
      } else {
        await this.tickDevice(schedule, now, result);
      }
    }
    return result;
  }

  private journalMissed(
    schedule: ScheduleRecord,
    occurrenceEpoch: number,
    reason: string,
    result: ScheduleTickResult,
  ) {
    if (
      this.store.recordMissedOccurrence({
        scheduleId: schedule.id,
        tenantId: schedule.tenantId,
        userId: schedule.userId,
        occurrenceEpoch,
        reason,
      })
    ) {
      result.missed.push({
        scheduleId: schedule.id,
        tenantId: schedule.tenantId,
        userId: schedule.userId,
        occurrenceEpoch,
        reason,
        recordedAt: Date.now(),
      });
    }
  }

  private tickCloud(schedule: ScheduleRecord, now: number, result: ScheduleTickResult) {
    const parsed = this.parse(schedule.cron);
    const due = cronOccurrencesBetween(parsed, schedule.timezone, schedule.nextRunAt - 1, now);
    if (!due.length) return;
    const threshold = this.options.misfireThresholdMs ?? DEFAULT_MISFIRE_THRESHOLD_MS;
    const missedEpochs = due.filter((epoch) => now - epoch > threshold);
    const freshEpochs = due.filter((epoch) => now - epoch <= threshold);

    // Missed occurrences are journaled BEFORE the schedule
    // advances past them, so a crash can never lose the record
    // (and the journal is idempotent if a tick repeats).
    const fireEpochs: number[] = [];
    if (schedule.missedPolicy === "catch_up_once" && missedEpochs.length) {
      const latest = missedEpochs[missedEpochs.length - 1];
      for (const epoch of missedEpochs.slice(0, -1)) {
        this.journalMissed(schedule, epoch, "missed_superseded_by_catch_up", result);
      }
      fireEpochs.push(latest);
    } else {
      for (const epoch of missedEpochs) {
        this.journalMissed(schedule, epoch, "missed_skip_policy", result);
      }
    }
    fireEpochs.push(...freshEpochs);

    if (!fireEpochs.length) {
      const next = nextCronOccurrence(parsed, schedule.timezone, now);
      this.store.setScheduleNextRunAt(schedule.id, next ?? NO_FUTURE_OCCURRENCE);
      return;
    }
    // Ascending: each materialization advances next_run_at past
    // its own occurrence in the same transaction, so a crash
    // mid-tick re-derives the remaining occurrences next tick
    // and the idempotency keys dedupe any overlap.
    fireEpochs.sort((a, b) => a - b);
    for (const epoch of fireEpochs) {
      const next = nextCronOccurrence(parsed, schedule.timezone, epoch);
      const { job, created } = this.store.materializeScheduledJob({
        schedule,
        occurrenceEpoch: epoch,
        newNextRunAt: next ?? NO_FUTURE_OCCURRENCE,
      });
      if (created) result.materialized.push(job);
    }
  }

  private async tickDevice(schedule: ScheduleRecord, now: number, result: ScheduleTickResult) {
    const parsed = this.parse(schedule.cron);
    const present = schedule.deviceId
      ? await (this.options.devicePresence?.(schedule.deviceId) ?? false)
      : false;
    const futureNext =
      nextCronOccurrence(parsed, schedule.timezone, now) ?? NO_FUTURE_OCCURRENCE;

    // Occurrences already waiting on the device.
    for (const pending of this.store.listPendingOccurrences(schedule.id)) {
      if (present) {
        const { job, created } = this.store.materializeScheduledJob({
          schedule,
          occurrenceEpoch: pending.occurrenceEpoch,
          newNextRunAt: schedule.nextRunAt,
          clearPendingEpoch: pending.occurrenceEpoch,
        });
        if (created) result.materialized.push(job);
      } else if (now > pending.occurrenceEpoch + schedule.deviceGraceMs) {
        this.journalMissed(schedule, pending.occurrenceEpoch, "device_absent_beyond_grace", result);
        this.store.removePendingOccurrence(schedule.id, pending.occurrenceEpoch);
      } else {
        result.waiting.push({
          scheduleId: schedule.id,
          occurrenceEpoch: pending.occurrenceEpoch,
        });
      }
    }

    // Occurrences maturing now.
    const due = cronOccurrencesBetween(parsed, schedule.timezone, schedule.nextRunAt - 1, now);
    for (const epoch of due) {
      if (present) {
        const { job, created } = this.store.materializeScheduledJob({
          schedule,
          occurrenceEpoch: epoch,
          newNextRunAt: futureNext,
        });
        if (created) result.materialized.push(job);
      } else if (now > epoch + schedule.deviceGraceMs) {
        this.journalMissed(schedule, epoch, "device_absent_beyond_grace", result);
      } else {
        this.store.addPendingOccurrence(schedule.id, epoch, epoch);
        result.waiting.push({ scheduleId: schedule.id, occurrenceEpoch: epoch });
      }
    }
    if (due.length) this.store.setScheduleNextRunAt(schedule.id, futureNext);
  }
}
