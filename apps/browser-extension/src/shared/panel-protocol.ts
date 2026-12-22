/**
 * Panel ↔ service-worker message protocol.
 *
 * The panel is a renderer: it holds NO credential material and no
 * server connection. Every request below is a plain instruction;
 * every response is a view (see background/pairing.ts PanelData)
 * from which the device token is absent by construction — the token
 * never leaves the service worker, in either direction.
 *
 * Slice 4 adds the execution surface: tab granting/revocation (the
 * worker's registry is the single source of truth; the panel renders
 * it and the open-tab list live) and the channel controls (connect,
 * stop). Grant instructions carry tab id + origin + scope only; the
 * worker validates them against its own tab view before the
 * registry changes.
 */

import type { PanelData } from "../background/pairing";
import type { TabGrantScope } from "../background/tab-registry";
import type { PermissionDecision } from "./permission-contract";

export interface AuthorizedTabView {
  tabId: number;
  origin: string;
  scope: string;
}

/** An open tab the user could authorize, metadata only. */
export interface OpenTabView {
  tabId: number;
  origin: string;
  title?: string;
}

export interface ChannelStatusView {
  state: "disconnected" | "connecting" | "connected";
  epoch: number | null;
  halted: boolean;
  inFlight: number;
}

export interface PanelState extends PanelData {
  tabs: AuthorizedTabView[];
  openTabs: OpenTabView[];
  channel: ChannelStatusView;
}

export type PanelMessage =
  | { type: "orba.getPanelState" }
  | { type: "orba.startPairing" }
  | { type: "orba.decidePermission"; requestId: string; decision: PermissionDecision }
  | { type: "orba.disconnectDevice" }
  | { type: "orba.listAuthorizedTabs" }
  | { type: "orba.grantTab"; tabId: number; origin: string; scope: TabGrantScope }
  | { type: "orba.revokeTab"; tabId: number }
  | { type: "orba.revokeOrigin"; origin: string }
  | { type: "orba.connectChannel" }
  | { type: "orba.stopExecution" };

export interface PanelErrorResponse {
  error: string;
}

export type PanelResponse = PanelState | { tabs: AuthorizedTabView[] } | PanelErrorResponse;

/** External message from the pairing callback page (design §3.4a). */
export interface GrantHandoffMessage {
  type: "orba.grant";
  code: string;
}

export interface GrantHandoffResponse {
  ok: boolean;
  phase: string;
}
