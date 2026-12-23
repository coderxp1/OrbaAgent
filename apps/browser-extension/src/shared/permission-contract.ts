/**
 * Permission contract — mirrors the Web app's permission API
 * (INVENTORY-B §1.3) so the side panel renders the SAME states with the
 * SAME decision vocabulary as Web and Desktop. The panel never invents
 * state: every field here is a field of GET /api/chat/permissions.
 *
 * Browser operations will arrive as requests whose `tool` is the
 * browser action class; `BrowserPermissionPayload` is the proposed
 * payload kind the server adds (design §3/§4) — declared here so the
 * panel and fixtures are written against it from the start.
 */

export type PermissionDecision = "allow_once" | "always_allow" | "deny_once" | "always_deny";

export type PermissionRequestStatus = "pending" | "decided" | "expired";

export type RunState = "active" | "ended" | "unknown";

export interface PermissionRequestView {
  id: string;
  tool: string;
  summary: string;
  status: PermissionRequestStatus;
  decision: PermissionDecision | null;
  createdAt: string;
  decidedAt: string | null;
  runState: RunState;
  expiresAt: string;
  dispatchStatus: string | null;
  dispatchOutcome: string | null;
}

/** Proposed browser payload kind (server change, not in this slice). */
export interface BrowserPermissionPayload {
  kind: "browser";
  action: string;
  origin: string;
  tabScope: "once" | "session" | "origin";
}

export interface PermissionCounts {
  [conversationId: string]: number;
}
