/**
 * Permission card renderer — a framework-free port of the Web app's
 * PermissionCard contract (INVENTORY-B §1.3). Same decision vocabulary,
 * same truthful state copy rules:
 *  - decision buttons appear ONLY for a pending, unexpired request;
 *  - a pending request on an ended run says so, and says the stored
 *    action will run exactly once if allowed (cycle 126 semantics);
 *  - an expired request states that expiry never authorized anything;
 *  - a dispatched request shows the recorded outcome, not a guess.
 */

import type { PermissionDecision, PermissionRequestView } from "../shared/permission-contract";

export type DecideHandler = (requestId: string, decision: PermissionDecision) => void;

const DECISIONS: { decision: PermissionDecision; label: string }[] = [
  { decision: "allow_once", label: "Allow once" },
  { decision: "always_allow", label: "Always allow" },
  { decision: "deny_once", label: "Deny" },
  { decision: "always_deny", label: "Always block" },
];

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createPermissionCard(
  request: PermissionRequestView,
  onDecide: DecideHandler,
): HTMLElement {
  const card = el("article", "perm-card");
  card.dataset.requestId = request.id;
  card.append(el("p", "perm-summary", request.summary));
  card.append(el("p", "perm-tool", request.tool));

  if (request.status === "pending") {
    if (request.runState === "ended") {
      card.append(
        el(
          "p",
          "perm-note",
          "This run has ended. If you allow it, Orba will run this once and report the result here.",
        ),
      );
    } else if (request.runState === "active") {
      card.append(el("p", "perm-note", "The agent is paused, waiting for your decision."));
    }
    const row = el("div", "perm-actions");
    for (const { decision, label } of DECISIONS) {
      const button = el("button", "perm-decision", label);
      button.type = "button";
      button.addEventListener("click", () => onDecide(request.id, decision));
      row.append(button);
    }
    card.append(row);
  } else if (request.status === "expired") {
    card.append(
      el("p", "perm-note", "This request expired without a decision. Nothing was authorized."),
    );
  } else {
    const decisionText =
      request.decision === "allow_once" || request.decision === "always_allow"
        ? "Allowed"
        : "Denied";
    card.append(el("p", "perm-note", decisionText));
    if (request.dispatchOutcome) {
      card.append(el("p", "perm-outcome", request.dispatchOutcome));
    } else if (request.dispatchStatus) {
      card.append(el("p", "perm-outcome", `Dispatch: ${request.dispatchStatus}`));
    }
  }
  return card;
}
