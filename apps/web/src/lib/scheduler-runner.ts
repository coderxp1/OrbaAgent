import { type ScheduleTickResult, Scheduler } from "@orbaagent/agent-runtime/durable-scheduler";
import { type BackgroundJobStore, getBackgroundJobStore } from "./jobs/store";

/**
 * F4 scheduler host loop (Workstream 02, engine live-wiring).
 *
 * The F4 Scheduler (core slice 3) shipped as a materializer with
 * no consumer: `Scheduler.tick()` had zero non-test callers, there
 * was no creation surface, and a stored schedule could never fire.
 * This module is the consumer the design deferred ("the tick-loop
 * host wiring lands with the host loop itself"): an interval loop
 * in the web process that calls `tick()` against the SAME durable
 * background-job journal the web tier already opens for the
 * job_manager tool (`lib/jobs/store`). Materialized cloud
 * occurrences land as QUEUED jobs, claimable under the store's
 * existing `claimNext` lease semantics; device-required
 * occurrences follow the F4 rules — they wait out their grace
 * window as pending/WAITING and are then journaled missed. They
 * are NEVER rerouted to cloud execution: location is a security
 * property of the job (§4.4), not a routing hint.
 *
 * Gating (default OFF): `instrumentation.register()` starts this
 * loop only when ORBA_SCHEDULER_ENABLED=1, so a deployment that
 * does not set it behaves exactly as before. With no jobs journal
 * configured (no ORBA_JOBS_DB_FILE / ORBA_PROJECT_DB_FILE) the
 * loop also stays off — there is nowhere durable to materialize.
 *
 * Device presence: no presence probe is wired in the web tier
 * yet, which is the Scheduler's fail-closed default (absent probe
 * = device never present). Device schedules therefore wait and
 * miss rather than executing anywhere until a channel reports
 * presence in a later slice.
 *
 * Import resolution (the slice-3 design risk): the Scheduler is
 * consumed through the `@orbaagent/agent-runtime/durable-scheduler`
 * package subpath, declared in the agent-runtime package.json
 * exports exactly like the pre-existing `./durable-jobs` subpath
 * this same tier already imports, and aliased to source in the
 * root vitest config exactly like every other durable subpath.
 * There is no special resolution path for it anywhere.
 */

export const DEFAULT_SCHEDULER_INTERVAL_MS = 30_000;
const MIN_INTERVAL_MS = 1_000;
/** The design budgets the host loop at a tick at least every 30 s. */
const MAX_INTERVAL_MS = 30_000;
const FIRST_TICK_DELAY_MS = 5_000;

/** The loop starts only on the exact opt-in value "1". */
export function schedulerEnabled(
  raw: string | undefined = process.env.ORBA_SCHEDULER_ENABLED,
): boolean {
  return raw === "1";
}

export function schedulerIntervalMs(
  raw: string | undefined = process.env.ORBA_SCHEDULER_INTERVAL_MS,
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SCHEDULER_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, Math.floor(parsed)));
}

/**
 * One materialization pass, with the outcome logged. Errors
 * propagate to the caller (the loop logs and continues; a test or
 * operator caller sees the failure directly).
 */
export async function tickSchedulerOnce(
  scheduler: Scheduler,
  nowMs?: number,
): Promise<ScheduleTickResult> {
  const result = await scheduler.tick(nowMs);
  if (result.materialized.length || result.missed.length || result.waiting.length) {
    console.info(
      `[SCHEDULER] tick materialized=${result.materialized.length} ` +
        `missed=${result.missed.length} waiting=${result.waiting.length}`,
    );
  }
  return result;
}

interface SchedulerRunnerState {
  timer?: ReturnType<typeof setTimeout>;
  stopped: boolean;
}
const stateKey = Symbol.for("orba.schedulerRunner");
function state(): SchedulerRunnerState {
  const g = globalThis as unknown as Record<symbol, SchedulerRunnerState | undefined>;
  if (!g[stateKey]) g[stateKey] = { stopped: true };
  return g[stateKey] as SchedulerRunnerState;
}

export interface SchedulerRunnerStartDeps {
  store?: BackgroundJobStore;
  scheduler?: Scheduler;
  intervalMs?: number;
  firstDelayMs?: number;
}

/**
 * Start the periodic tick loop (idempotent). Returns false when
 * the journal is not configured in this process — scheduling then
 * stays inert, as it was before this loop existed.
 */
export function startSchedulerRunner(deps: SchedulerRunnerStartDeps = {}): boolean {
  const current = state();
  if (!current.stopped) return true;
  const store = deps.store ?? getBackgroundJobStore();
  if (!store) return false;
  const scheduler = deps.scheduler ?? new Scheduler(store);
  const interval = deps.intervalMs ?? schedulerIntervalMs();
  const firstDelay = deps.firstDelayMs ?? Math.min(interval, FIRST_TICK_DELAY_MS);
  current.stopped = false;
  const tick = async () => {
    if (current.stopped) return;
    try {
      await tickSchedulerOnce(scheduler);
    } catch {
      console.warn("[SCHEDULER] tick failed; the loop continues on the next interval.");
    }
    if (!current.stopped) {
      current.timer = setTimeout(tick, interval);
      current.timer.unref?.();
    }
  };
  current.timer = setTimeout(tick, firstDelay);
  current.timer.unref?.();
  return true;
}

/** Stop the loop (used by tests and graceful shutdown hooks). */
export function stopSchedulerRunner() {
  const current = state();
  current.stopped = true;
  if (current.timer) clearTimeout(current.timer);
  current.timer = undefined;
}
