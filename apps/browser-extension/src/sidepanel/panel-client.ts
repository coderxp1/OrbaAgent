/**
 * Panel-side client for the worker message protocol.
 *
 * DOM-free on purpose: the presentation model below is the panel's
 * complete state vocabulary, derived purely from the worker's
 * status view, so it is unit-testable without a browser. The panel
 * holds no credential material — the messages it sends are plain
 * instructions and the responses are views (shared/panel-protocol).
 */

import type { PairingStatusView } from "../background/pairing";
import type { PanelMessage, PanelResponse, PanelState } from "../shared/panel-protocol";

export type PanelSender = (message: PanelMessage) => Promise<PanelResponse>;

export interface StatusPresentation {
  heading: string;
  body: string;
  action: "pair" | "disconnect" | null;
  actionLabel: string | null;
}

export function presentStatus(status: PairingStatusView): StatusPresentation {
  switch (status.phase) {
    case "paired":
      return {
        heading: "Connected",
        body: "This browser is paired with your Orba account.",
        action: "disconnect",
        actionLabel: "Disconnect this browser",
      };
    case "pairing":
      return {
        heading: "Pairing…",
        body: "Finish signing in in the tab that opened. The pairing code expires 90 seconds after it is issued; this panel updates when pairing completes.",
        action: null,
        actionLabel: null,
      };
    case "pairing-expired":
      return {
        heading: "Pairing expired",
        body: "The pairing code expired before it was redeemed. Nothing was authorized. Start pairing again when you are ready.",
        action: "pair",
        actionLabel: "Pair this browser",
      };
    case "grant-burned":
      return {
        heading: "Pairing stopped for safety",
        body: "Too many redemption attempts were made against that pairing code, so it was burned. Nothing was authorized. Start pairing again when you are ready.",
        action: "pair",
        actionLabel: "Pair this browser",
      };
    case "revoked":
      return {
        heading: "Device revoked",
        body: "This browser's device access was revoked and its local credentials were wiped. Pair again to register it as a new device.",
        action: "pair",
        actionLabel: "Pair this browser",
      };
    case "unpaired":
      return {
        heading: "Not paired",
        body:
          status.notice === "session-ended"
            ? "Your earlier pairing ended when the browser session closed. Pair again to reconnect this browser."
            : "Pair this browser to connect it to your Orba account. You will sign in on the Orba website — the extension never sees your password.",
        action: "pair",
        actionLabel: "Pair this browser",
      };
  }
}

export function isPanelState(response: PanelResponse): response is PanelState {
  return typeof response === "object" && response !== null && "status" in response;
}

export function panelError(response: PanelResponse): string | null {
  if (typeof response === "object" && response !== null && "error" in response) {
    return String((response as { error: unknown }).error);
  }
  return null;
}
