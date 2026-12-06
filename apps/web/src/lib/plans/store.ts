import * as path from "node:path";
import { TaskPlanStore } from "@orbaagent/agent-runtime/durable-task-plans";

export { TaskPlanStore };

/**
 * Location of the durable task plan journal.
 *
 * `ORBA_PLAN_DB_FILE` wins; otherwise the journal lives next to the
 * Projects database (same persistent volume) as `orba-task-plans.sqlite`.
 * Without either setting the journal is disabled and plans stay in-memory,
 * which keeps unit tests and ad-hoc deployments inert.
 */
export function taskPlansDbFile(): string | undefined {
  const explicit = process.env.ORBA_PLAN_DB_FILE?.trim();
  if (explicit) return explicit;
  const projects = process.env.ORBA_PROJECT_DB_FILE?.trim();
  if (projects) return path.join(path.dirname(projects), "orba-task-plans.sqlite");
  return undefined;
}

type StoreCache = Map<string, TaskPlanStore>;
const cacheKey = Symbol.for("orba.taskPlanStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

/**
 * Process-wide store handle (one connection per file). Opening marks plans
 * orphaned by a previous server instance as interrupted, which is exactly
 * the "server restarted" signal the restore path relies on.
 */
export function getTaskPlanStore(): TaskPlanStore | undefined {
  const file = taskPlansDbFile();
  if (!file) return undefined;
  const existing = cache().get(file);
  if (existing) return existing;
  const store = TaskPlanStore.open(file);
  cache().set(file, store);
  return store;
}

/** Test hook: drop cached handles (e.g. to simulate a server restart). */
export function resetTaskPlanStores() {
  for (const store of cache().values()) {
    try {
      store.close();
    } catch {}
  }
  cache().clear();
}
