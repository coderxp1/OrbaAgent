import * as path from "node:path";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";

export type { MediaJob, MediaJobStatus } from "@orbaagent/agent-runtime/durable-media-jobs";
export { MediaJobStore };

/**
 * Location of the durable media job journal.
 *
 * `ORBA_MEDIA_JOBS_DB_FILE` wins; otherwise the journal lives next to the
 * Projects database (same persistent volume) as `orba-media-jobs.sqlite`.
 * Without either setting the journal is disabled and the chat route behaves as
 * before (no recovery), which keeps unit tests and ad-hoc deployments inert.
 */
export function mediaJobsDbFile(): string | undefined {
  const explicit = process.env.ORBA_MEDIA_JOBS_DB_FILE?.trim();
  if (explicit) return explicit;
  const projects = process.env.ORBA_PROJECT_DB_FILE?.trim();
  if (projects) return path.join(path.dirname(projects), "orba-media-jobs.sqlite");
  return undefined;
}

type StoreCache = Map<string, MediaJobStore>;
const cacheKey = Symbol.for("orba.mediaJobStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

/**
 * Process-wide store handle (one connection per file). Opening marks jobs owned
 * by a previous server instance as interrupted, which is exactly the
 * "server restarted" signal the recovery path relies on.
 */
export function getMediaJobStore(): MediaJobStore | undefined {
  const file = mediaJobsDbFile();
  if (!file) return undefined;
  const existing = cache().get(file);
  if (existing) return existing;
  const store = MediaJobStore.open(file);
  cache().set(file, store);
  return store;
}

/** Test hook: drop cached handles (e.g. to simulate a server restart). */
export function resetMediaJobStores() {
  for (const store of cache().values()) {
    try {
      store.close();
    } catch {}
  }
  cache().clear();
}
