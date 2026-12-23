import * as path from "node:path";
import { BackgroundJobStore } from "@orbaagent/agent-runtime/durable-jobs";

export { BackgroundJobStore };

/**
 * Location of the durable background job journal.
 *
 * `ORBA_JOBS_DB_FILE` wins; otherwise the journal lives next to the
 * Projects database (same persistent volume) as `orba-background-jobs.sqlite`.
 * Without either setting the journal is disabled and the job_manager tool
 * reports EXECUTOR_UNAVAILABLE, which keeps unit tests and ad-hoc
 * deployments inert.
 */
export function backgroundJobsDbFile(): string | undefined {
  const explicit = process.env.ORBA_JOBS_DB_FILE?.trim();
  if (explicit) return explicit;
  const projects = process.env.ORBA_PROJECT_DB_FILE?.trim();
  if (projects) return path.join(path.dirname(projects), "orba-background-jobs.sqlite");
  return undefined;
}

type StoreCache = Map<string, BackgroundJobStore>;
const cacheKey = Symbol.for("orba.backgroundJobStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

/**
 * Process-wide store handle (one connection per file). Opening fails jobs
 * that were still running under a previous server instance as interrupted,
 * matching the other durable journals.
 */
export function getBackgroundJobStore(): BackgroundJobStore | undefined {
  const file = backgroundJobsDbFile();
  if (!file) return undefined;
  const existing = cache().get(file);
  if (existing) return existing;
  const store = BackgroundJobStore.open(file);
  cache().set(file, store);
  return store;
}

/** Test hook: drop cached handles (e.g. to simulate a server restart). */
export function resetBackgroundJobStores() {
  for (const store of cache().values()) {
    try {
      store.close();
    } catch {}
  }
  cache().clear();
}
