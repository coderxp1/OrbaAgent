import { randomUUID } from "node:crypto";
import { BridgeMcpMethodSource } from "./capability-methods/bridge-mcp";
import { ComposioManagedAppsMethodSource } from "./capability-methods/composio-managed-apps";
import type {
  AuthorizationCardRef,
  MethodCandidate,
  MethodSource,
  RouteCheckpoint,
  RouteOutcome,
  RouteRequest,
} from "./capability-methods/method-source";
import { OfficialApiMethodSource } from "./capability-methods/official-apis";
import { PersonalSkillsMethodSource } from "./capability-methods/skills";
import { getRouteCheckpointByCard, recordRouterDecision } from "./capability-router-store";
import { liveTaskGrantForTool } from "./permissions";
import {
  createPermissionRequest,
  findDeniedPermissionRequest,
  getPermissionRequest,
  getToolPolicy,
  type PermissionRequestRecord,
} from "./permissions-store";

export type {
  AuthorizationCardRef,
  MethodCandidate,
  MethodProvider,
  MethodRung,
  MethodSource,
  MethodStatus,
  OperationIntent,
  RouteCheckpoint,
  RouteOutcome,
  RouteRequest,
} from "./capability-methods/method-source";

/**
 * The capability router (core engine F1, CORE-ENGINE-DESIGN.md
 * §1): the shared server-side selector every profile calls. It
 * enumerates execution methods from live substrate state,
 * applies the authorization filter — denied means denied, §1.4 —
 * ranks the survivors (rung order, then recorded reliability),
 * decides, and journals every outcome in the router decision
 * store.
 *
 * The router SELECTS, never authorizes: execution-time gates
 * stay where they are (`authorizeBridgeTool` for bridge tools,
 * the hub's approval/cost gates for MCP tools, OAuth scopes for
 * connectors). Nothing here can talk a gate into allowing
 * something; the filter can only remove methods or end the
 * route.
 */

export interface RouteOperationOptions {
  /** Method sources to enumerate; defaults to the live rung
   *  1–3 adapters plus the rung-6 personal-skills source. Tests
   *  and future rungs inject their own. */
  sources?: MethodSource[];
  decisionId?: string;
  /** Set when this call re-evaluates a card's checkpoint. */
  resumedFromDecisionId?: string;
  /** A method whose authorization a user decision has already
   *  satisfied (checkpoint resumption after an approval): if it
   *  is the top survivor and its only blocker is the
   *  authorization step, it routes. Set only by
   *  `reevaluateRouteCheckpoint`, only after the approving
   *  request's recorded state was checked. */
  authorizationSatisfiedForMethodId?: string;
}

export function defaultMethodSources(): MethodSource[] {
  return [
    new ComposioManagedAppsMethodSource(),
    new BridgeMcpMethodSource(),
    new OfficialApiMethodSource(),
    // Rung 6: the caller's enabled, validated personal skills.
    // Enumerates nothing when no skills registry is configured.
    new PersonalSkillsMethodSource(),
  ];
}

interface DenialVerdict {
  filter: string;
  reason: string;
}

/**
 * Operation-level denials (design §1.4): any one of these ends
 * the whole route as `denied`, whatever methods survive —
 * switching methods for a denied operation is circumvention.
 * Checked before ranking, against the operation identity.
 */
function operationDenial(req: RouteRequest, candidates: MethodCandidate[]): DenialVerdict | null {
  const identity = req.identity;
  const decided = findDeniedPermissionRequest(identity, {
    summaryHash: req.intent.summaryHash,
    coreKey: req.intent.coreKey ?? undefined,
  });
  if (decided) {
    return {
      filter: "denied_operation",
      reason:
        "this operation was already denied by the user; a denied operation is not re-asked through another method",
    };
  }
  if (req.intent.tool) {
    if (getToolPolicy(identity, req.intent.tool)?.mode === "deny") {
      return {
        filter: "standing_deny",
        reason: "blocked by the user's permission settings for this tool",
      };
    }
    const grant = liveTaskGrantForTool(identity, req.conversationId, req.runId, req.intent.tool);
    if (grant?.mode === "deny") {
      return {
        filter: "task_deny_grant",
        reason: "denied for this task by the user's earlier decision in this run",
      };
    }
  }
  const explicit = candidates.find((candidate) => candidate.denial?.scope === "operation");
  if (explicit?.denial) return { filter: explicit.denial.filter, reason: explicit.denial.reason };
  return null;
}

/**
 * Candidate-level denials: a standing policy or task grant
 * against the candidate's own tool (when it is not the intent's
 * tool — that case is operation-level, above), or a denial the
 * enumerating substrate attached to this one method (a revoked
 * connection among several). Removes only that candidate; the
 * filter is named in the journal either way.
 */
function candidateDenial(req: RouteRequest, candidate: MethodCandidate): DenialVerdict | null {
  if (candidate.denial?.scope === "candidate") {
    return { filter: candidate.denial.filter, reason: candidate.denial.reason };
  }
  if (candidate.tool && candidate.tool !== req.intent.tool) {
    if (getToolPolicy(req.identity, candidate.tool)?.mode === "deny") {
      return {
        filter: "standing_deny",
        reason: `blocked by the user's permission settings for ${candidate.tool}`,
      };
    }
    const grant = liveTaskGrantForTool(
      req.identity,
      req.conversationId,
      req.runId,
      candidate.tool,
    );
    if (grant?.mode === "deny") {
      return {
        filter: "task_deny_grant",
        reason: `denied for this task for ${candidate.tool}`,
      };
    }
  }
  return null;
}

/** Rung order first (the §5 ladder is the product's stated
 *  preference), then recorded reliability, then method id so
 *  the ranking is deterministic. */
function rankCandidates(candidates: MethodCandidate[]): MethodCandidate[] {
  return [...candidates].sort(
    (a, b) =>
      a.rung - b.rung ||
      (b.reliability ?? 0.5) - (a.reliability ?? 0.5) ||
      a.methodId.localeCompare(b.methodId),
  );
}

/**
 * Issues the card a `needs_authorization` outcome references.
 * Bridge candidates get a real permission request — the existing
 * card chassis — whose row carries the operation payload as
 * before; EVERY card also carries the route checkpoint in the
 * router decision record, so a decision re-enters
 * `routeOperation` (§1.5) instead of blindly executing.
 * Connector candidates reference the connection-card surface by
 * decision id; hub candidates reference the route decision
 * itself (their approval UI is the hub's own).
 */
function issueCard(
  req: RouteRequest,
  decisionId: string,
  candidate: MethodCandidate,
): AuthorizationCardRef {
  if (candidate.methodId.startsWith("bridge:") && candidate.tool) {
    const record = createPermissionRequest({
      id: `perm_${randomUUID()}`,
      identity: req.identity,
      conversationId: req.conversationId,
      tool: candidate.tool,
      summary: req.intent.summary,
      payload: req.intent.payload,
      runId: req.runId,
    });
    return { kind: "permission", id: record.id, requestId: record.id, decisionId };
  }
  if (candidate.provider === "connector") {
    return { kind: "connection", id: `route-card:${decisionId}`, decisionId };
  }
  return { kind: "route", id: `route-card:${decisionId}`, decisionId };
}

export async function routeOperation(
  req: RouteRequest,
  options: RouteOperationOptions = {},
): Promise<RouteOutcome> {
  const decisionId = options.decisionId ?? `route_${randomUUID()}`;
  const sources = options.sources ?? defaultMethodSources();
  const settled = await Promise.allSettled(sources.map((source) => source.enumerate(req)));
  const candidates: MethodCandidate[] = [];
  const sourceErrors: string[] = [];
  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      candidates.push(...result.value);
    } else {
      // A failing source contributes zero candidates and a
      // journal note; it never fails the route open (§1.8).
      sourceErrors.push(
        `rung_${sources[index].rung}:${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
      );
    }
  });

  const finish = (
    outcome: RouteOutcome,
    extra: {
      filters: string[];
      reason?: string | null;
      card?: AuthorizationCardRef | null;
      checkpoint?: RouteCheckpoint | null;
    },
  ): RouteOutcome => {
    recordRouterDecision({
      decisionId,
      tenantId: req.identity.tenantId,
      userId: req.identity.userId,
      conversationId: req.conversationId,
      runId: req.runId ?? null,
      profile: req.profile,
      intent: req.intent,
      candidates,
      filters: extra.filters,
      sourceErrors,
      outcome: outcome.outcome,
      chosenMethodId:
        outcome.outcome === "routed" || outcome.outcome === "needs_authorization"
          ? outcome.candidate.methodId
          : null,
      reason: extra.reason ?? null,
      card: extra.card ?? null,
      checkpoint: extra.checkpoint ?? null,
      resumedFromDecisionId: options.resumedFromDecisionId ?? null,
    });
    return outcome;
  };

  // 1. Authorization filter, operation level (§1.4): a denied
  // operation ends here — no ranking, no card, no method switch.
  const denial = operationDenial(req, candidates);
  if (denial) {
    const outcome: RouteOutcome = {
      outcome: "denied",
      decisionId,
      reason: denial.reason,
      filters: [denial.filter],
    };
    return finish(outcome, { filters: [denial.filter], reason: denial.reason });
  }

  // 2. Authorization filter, candidate level.
  const filters: string[] = [];
  const survivors: MethodCandidate[] = [];
  for (const candidate of candidates) {
    const verdict = candidateDenial(req, candidate);
    if (verdict) {
      filters.push(verdict.filter);
      continue;
    }
    survivors.push(candidate);
  }
  if (!survivors.length) {
    if (filters.length) {
      const outcome: RouteOutcome = {
        outcome: "denied",
        decisionId,
        reason: "every method for this operation was removed by an authorization denial",
        filters,
      };
      return finish(outcome, { filters, reason: outcome.reason });
    }
    const outcome: RouteOutcome = {
      outcome: "unavailable",
      decisionId,
      reason: "no method is available for this operation",
      considered: candidates,
      filters,
    };
    return finish(outcome, { filters, reason: outcome.reason });
  }

  // 3. Rank, then decide on the top survivor. An authorizable
  // top choice produces a card rather than silently dropping to
  // a weaker rung — falling through would make the ladder's
  // order meaningless (§1.3 step 4).
  const ranked = rankCandidates(survivors);
  const top = ranked[0];
  const satisfied = options.authorizationSatisfiedForMethodId === top.methodId;
  if (top.status === "available" || (satisfied && top.status !== "unavailable")) {
    const outcome: RouteOutcome = { outcome: "routed", decisionId, candidate: top, filters };
    return finish(outcome, { filters });
  }
  if (top.status === "not_connected" || top.status === "requires_approval") {
    const card = issueCard(req, decisionId, top);
    const checkpoint: RouteCheckpoint = { request: req, decisionId, candidate: top, card };
    const outcome: RouteOutcome = {
      outcome: "needs_authorization",
      decisionId,
      candidate: top,
      card,
      filters,
    };
    return finish(outcome, { filters, card, checkpoint });
  }
  const outcome: RouteOutcome = {
    outcome: "unavailable",
    decisionId,
    reason: top.statusReason ?? `the best method for this operation is ${top.status}`,
    considered: ranked,
    filters,
  };
  return finish(outcome, { filters, reason: outcome.reason });
}

/**
 * Re-evaluates a card's checkpoint (design §1.5): substrate
 * state may have changed since the card was issued, so the
 * route is decided again from the checkpoint — never assumed.
 * When the caller names the approving permission request and
 * that request's recorded state is "allowed", the approval
 * satisfies the checkpoint candidate's authorization step (the
 * decision IS the authorization for that method); every other
 * filter — standing deny, a newer decided denial, substrate
 * changes — still applies in full.
 */
export async function reevaluateRouteCheckpoint(
  checkpoint: RouteCheckpoint,
  options: RouteOperationOptions & { approvedRequestId?: string } = {},
): Promise<RouteOutcome> {
  let authorizationSatisfiedForMethodId = options.authorizationSatisfiedForMethodId;
  if (!authorizationSatisfiedForMethodId && options.approvedRequestId) {
    const record = getPermissionRequest(checkpoint.request.identity, options.approvedRequestId);
    if (record?.status === "allowed") {
      authorizationSatisfiedForMethodId = checkpoint.candidate.methodId;
    }
  }
  return routeOperation(checkpoint.request, {
    ...options,
    authorizationSatisfiedForMethodId,
    resumedFromDecisionId: checkpoint.decisionId,
  });
}

/**
 * The permission resumption dispatcher's route check: for a
 * decided permission request that carries a route checkpoint,
 * re-evaluate and report whether the stored payload may execute
 * ("execute" — the re-evaluated route still selects the
 * checkpoint's own method) or must not ("skip" — the route
 * changed, was denied, or needs a fresh decision; executing the
 * stored payload anyway would be blind execution). Returns null
 * when the request carries no checkpoint: the ordinary
 * resumption flow then applies unchanged.
 */
export async function routeReevaluationForRecord(
  record: PermissionRequestRecord,
  options: RouteOperationOptions = {},
): Promise<{ action: "execute" | "skip"; text: string; outcome: RouteOutcome } | null> {
  const checkpoint = getRouteCheckpointByCard(record.id);
  if (!checkpoint) return null;
  const outcome = await reevaluateRouteCheckpoint(checkpoint, {
    ...options,
    approvedRequestId: record.id,
  });
  if (outcome.outcome === "routed" && outcome.candidate.methodId === checkpoint.candidate.methodId) {
    return { action: "execute", text: "", outcome };
  }
  const text =
    outcome.outcome === "denied"
      ? `The operation you approved was re-evaluated before it ran and is now denied (${outcome.reason}). It was not run.`
      : `The operation you approved was re-evaluated before it ran and did not proceed as approved (route outcome: ${outcome.outcome}). The stored operation was not run.`;
  return { action: "skip", text, outcome };
}
