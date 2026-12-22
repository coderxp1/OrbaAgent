import type { PermissionPayload } from "../permissions-store";

/**
 * Shared types for the capability router (core engine F1,
 * CORE-ENGINE-DESIGN.md §1). One file per rung implements
 * `MethodSource`; the router (`lib/capability-router.ts`) is the
 * only consumer. Candidates are enumerated from live substrate
 * state at request time — never synthesized from model text and
 * never a static list of integrations.
 */

export type MethodRung = 1 | 2 | 3 | 4 | 5 | 6;
export type MethodProvider = "connector" | "mcp" | "api" | "browser" | "device" | "skill";

export type MethodStatus =
  | "available"
  | "not_connected"
  | "requires_approval"
  | "requires_runtime"
  | "unavailable";

export interface OperationIntent {
  /** A concrete tool-shaped operation, when the caller has one. */
  tool?: string;
  /** A capability-shaped intent ("read this connected app") when
   *  no tool is chosen yet. */
  capability?: string;
  operationClass: string; // e.g. "read" | "write" | "publish" | "execute"
  summary: string; // human text, card + journal
  payload?: PermissionPayload; // bridge-shaped, when tool is a bridge tool
  summaryHash: string; // operation identity (see design header)
  coreKey?: string | null; // cycle-128 destructive core, when present
  costClass: "non-billable" | "billable";
  location: "cloud" | "browser" | "desktop" | "any";
}

/**
 * An authorization denial discovered while enumerating. Scope
 * decides what the denial attaches to (design §1.4):
 * - "operation": the denial is about the operation itself, so
 *   the whole route ends as denied — no other method may be
 *   tried and no card may be presented for it.
 * - "candidate": the denial is about this one method (e.g. one
 *   revoked connection among several), so only this candidate is
 *   removed; the filter that removed it is still journaled.
 */
export interface CandidateDenial {
  scope: "operation" | "candidate";
  /** Journal filter name, e.g. "standing_deny". */
  filter: string;
  reason: string;
}

export interface MethodCandidate {
  rung: MethodRung;
  provider: MethodProvider;
  methodId: string; // stable id, e.g. "connector:instagram:publish"
  label: string;
  status: MethodStatus;
  /** Why this status, for the journal (never user-facing raw). */
  statusReason?: string;
  connectionId?: string; // connector / hub connection, when applicable
  toolDigest?: string; // hub tools: the approval digest
  /** The executable tool this candidate would run, when it has
   *  one: the bridge tool name, the connector read tool, or the
   *  hub remote tool name. Standing policies and task grants are
   *  keyed by this name. */
  tool?: string;
  /** The provider operation slug (connector candidates). */
  operation?: string;
  /** Reliability signal in [0, 1] from the substrate's recorded
   *  execution outcomes; absent means "no signal" (the router
   *  ranks it as the neutral default). */
  reliability?: number;
  denial?: CandidateDenial;
}

export interface RouteRequest {
  identity: { tenantId: string; userId: string };
  conversationId: string;
  runId?: string;
  profile: string; // one of the five profile ids
  intent: OperationIntent;
}

export interface AuthorizationCardRef {
  kind: "permission" | "connection" | "route";
  id: string;
  decisionId: string;
  /** The permission_requests row, for bridge permission cards. */
  requestId?: string;
}

/**
 * What a card persists so a later decision re-enters the router
 * instead of blindly executing (design §1.5): the full request,
 * the decision that chose the candidate, and the candidate
 * itself.
 */
export interface RouteCheckpoint {
  request: RouteRequest;
  decisionId: string;
  candidate: MethodCandidate;
  card: AuthorizationCardRef;
}

export type RouteOutcome =
  | { outcome: "routed"; decisionId: string; candidate: MethodCandidate; filters: string[] }
  | {
      outcome: "needs_authorization";
      decisionId: string;
      candidate: MethodCandidate;
      card: AuthorizationCardRef;
      filters: string[];
    }
  | { outcome: "denied"; decisionId: string; reason: string; filters: string[] }
  | {
      outcome: "unavailable";
      decisionId: string;
      reason: string;
      considered: MethodCandidate[];
      filters: string[];
    };

export interface MethodSource {
  rung: MethodRung;
  enumerate(req: RouteRequest): Promise<MethodCandidate[]>;
}
