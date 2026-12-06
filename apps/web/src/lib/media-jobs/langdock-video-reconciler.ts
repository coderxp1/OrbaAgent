import {
  LANGDOCK_VIDEO_PROVIDER,
  type MediaJobStore,
} from "@orbaagent/agent-runtime/durable-media-jobs";
import {
  type LangdockVideoReaderDeps,
  reconcileLangdockVideoJob,
} from "./langdock-video-status";
import { getMediaJobStore } from "./store";

/**
 * Background reconciliation for Langdock/HeyGen video jobs.
 *
 * Until now a Langdock job only progressed while some client polled
 * `GET /api/media/jobs`. This loop gives the server the same ability: it
 * periodically scans the durable journal for open Langdock jobs (across
 * tenants) and reconciles each one through the read-only status readers,
 * under the job's OWN tenant/user scope. A job therefore completes — with
 * its verified MP4 ingested and retained — even when no browser is open.
 *
 * The sweep never submits provider work and cannot double-drive a job: the
 * journal's recovery claim (lease + 30s minimum provider interval) is the
 * single arbiter shared with the client-poll path, so whichever path claims
 * a job first does the read and the other observes the outcome.
 *
 * Started from `instrumentation.ts` when a Langdock pilot mode that can
 * submit (single-render or general) is configured; it never starts under
 * tests (instrumentation is not loaded there) and can be disabled with
 * ORBA_LANGDOCK_VIDEO_RECONCILER=off. The sweep interval is
 * ORBA_LANGDOCK_VIDEO_RECONCILER_INTERVAL_MS (default 60s).
 */

export const DEFAULT_LANGDOCK_RECONCILER_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 10 * 60_000;
const FIRST_SWEEP_DELAY_MS = 5_000;

export function langdockReconcilerIntervalMs(
  raw: string | undefined = process.env.ORBA_LANGDOCK_VIDEO_RECONCILER_INTERVAL_MS,
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LANGDOCK_RECONCILER_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, Math.floor(parsed)));
}

export interface LangdockReconcileSweepResult {
  scanned: number;
  completed: number;
  failed: number;
  errors: number;
}

/** One sweep over every open Langdock job in the journal. */
export async function reconcileOpenLangdockVideoJobs(
  store: MediaJobStore,
  deps: LangdockVideoReaderDeps = {},
): Promise<LangdockReconcileSweepResult> {
  const open = store.listOpenByProvider(LANGDOCK_VIDEO_PROVIDER);
  const result: LangdockReconcileSweepResult = {
    scanned: open.length,
    completed: 0,
    failed: 0,
    errors: 0,
  };
  for (const job of open) {
    // Reconcile strictly under the job's own scope: the readers and the
    // ingest bind artifacts to that tenant, and the store's owner checks
    // reject anything else.
    const scope = { tenantId: job.tenantId, userId: job.userId };
    try {
      const after = await reconcileLangdockVideoJob(store, scope, job, deps);
      if (after?.status === "completed") result.completed += 1;
      else if (after?.status === "failed") result.failed += 1;
    } catch (error) {
      // A failed or ambiguous read leaves the job open for a later sweep,
      // exactly like a failed client poll. It never resubmits.
      result.errors += 1;
      const code = (error as { code?: unknown } | null)?.code;
      console.warn(
        `[MEDIA JOBS] Background Langdock status check failed for ${job.jobId}` +
          `${typeof code === "string" ? ` (${code})` : ""}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return result;
}

interface ReconcilerState {
  timer?: ReturnType<typeof setTimeout>;
  stopped: boolean;
}
const stateKey = Symbol.for("orba.langdockVideoReconciler");
function state(): ReconcilerState {
  const g = globalThis as unknown as Record<symbol, ReconcilerState | undefined>;
  if (!g[stateKey]) g[stateKey] = { stopped: true };
  return g[stateKey] as ReconcilerState;
}

export interface LangdockVideoReconcilerStartDeps {
  store?: MediaJobStore;
  intervalMs?: number;
  readerDeps?: LangdockVideoReaderDeps;
}

/**
 * Start the periodic sweep (idempotent). Returns false when the journal is
 * not configured in this process — reconciliation then stays with the
 * client-poll path, as before.
 */
export function startLangdockVideoReconciler(deps: LangdockVideoReconcilerStartDeps = {}): boolean {
  const current = state();
  if (!current.stopped) return true;
  const store = deps.store ?? getMediaJobStore();
  if (!store) return false;
  const interval = deps.intervalMs ?? langdockReconcilerIntervalMs();
  current.stopped = false;
  const tick = async () => {
    if (current.stopped) return;
    try {
      await reconcileOpenLangdockVideoJobs(store, deps.readerDeps);
    } catch {
      console.warn("[MEDIA JOBS] Langdock background reconciliation sweep failed.");
    }
    if (!current.stopped) {
      current.timer = setTimeout(tick, interval);
      current.timer.unref?.();
    }
  };
  current.timer = setTimeout(tick, Math.min(interval, FIRST_SWEEP_DELAY_MS));
  current.timer.unref?.();
  return true;
}

/** Stop the sweep (used by tests and graceful shutdown hooks). */
export function stopLangdockVideoReconciler() {
  const current = state();
  current.stopped = true;
  if (current.timer) clearTimeout(current.timer);
  current.timer = undefined;
}
