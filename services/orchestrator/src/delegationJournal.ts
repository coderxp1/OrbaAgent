import { createHash } from "node:crypto";
import type { HubStore } from "@orbaagent/agent-runtime";
import type { DelegatedTask, DelegationExecution } from "./delegatedPlan.js";

const namespace = "delegated-proposals";

type Outcome = { proposal: string } | { unknown: true };
type Record = {
  scope: { tenantId: string; userId: string; runId: string };
  taskId: string;
  planDigest: string;
  startedAt: number;
  settledAt?: number;
  outcome?: Outcome;
  reconciliation?: { providerEvidenceId: string; reconciledAt: number };
};

/** Uses the exclusive MCP Hub store. An interrupted dispatch remains quarantined. */
export function openDelegationJournal(
  store: Pick<HubStore, "get" | "put" | "transaction">,
  scope: Record["scope"],
  tasks: readonly DelegatedTask[],
): Pick<DelegationExecution, "claim" | "settle"> & {
  reconcileDiscarded(taskId: string, providerEvidenceId: string): void;
} {
  const { tenantId, userId, runId } = scope;
  if (!tenantId || !userId || !runId) throw new Error("Delegation requires an owned run");
  const planDigest = createHash("sha256").update(JSON.stringify(tasks)).digest("hex");
  const planKey = JSON.stringify([tenantId, userId, runId]);
  const allowed = new Set(tasks.map((task) => task.id));
  const keyFor = (id: string) => {
    if (!allowed.has(id)) throw new Error("Unknown delegated task");
    return JSON.stringify([tenantId, userId, runId, id]);
  };
  return {
    claim(taskId) {
      const key = keyFor(taskId);
      return store.transaction(() => {
        const acceptedPlan = store.get<string>(namespace, planKey);
        if (acceptedPlan && acceptedPlan !== planDigest) throw new Error("Delegated plan changed during recovery");
        if (!acceptedPlan) store.put(namespace, planKey, planDigest);
        const previous = store.get<Record>(namespace, key);
        if (!previous) {
          store.put(namespace, key, { scope: { tenantId, userId, runId }, taskId, planDigest, startedAt: Date.now() });
          return;
        }
        if (previous.outcome && "proposal" in previous.outcome) return previous.outcome;
        throw new Error("Delegated dispatch requires reconciliation");
      });
    },
    settle(taskId, outcome) {
      const key = keyFor(taskId);
      store.transaction(() => {
        const previous = store.get<Record>(namespace, key);
        if (!previous || previous.planDigest !== planDigest || previous.outcome)
          throw new Error("Delegated task has no open claim");
        store.put(namespace, key, { ...previous, outcome, settledAt: Date.now() });
      });
    },
    // A verified operator disposition closes the audit record. It never
    // publishes a late result or makes the same task eligible for dispatch.
    reconcileDiscarded(taskId, providerEvidenceId) {
      if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(providerEvidenceId))
        throw new Error("Reconciliation requires a verified provider evidence ID");
      const key = keyFor(taskId);
      store.transaction(() => {
        const previous = store.get<Record>(namespace, key);
        if (!previous || previous.planDigest !== planDigest || previous.reconciliation ||
            (previous.outcome && "proposal" in previous.outcome))
          throw new Error("Delegated task cannot be reconciled");
        store.put(namespace, key, { ...previous, outcome: { unknown: true },
          reconciliation: { providerEvidenceId, reconciledAt: Date.now() } });
      });
    },
  };
}
