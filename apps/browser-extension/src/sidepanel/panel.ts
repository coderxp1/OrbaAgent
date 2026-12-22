/**
 * Side panel — live build (slice 3).
 *
 * Renders connection status, device identity, permission cards and
 * recent activity from LIVE state fetched through the service
 * worker (shared/panel-protocol). The panel has no server connection
 * and holds no credential material: it sends plain instructions to
 * the worker and renders the views it returns. Earlier scaffold
 * fixtures are gone — every state shown here is the worker's actual
 * state, including the fail-closed ones (unpaired, pairing expired,
 * grant burned, device revoked), each rendered with its correct
 * next action.
 */

import type { PanelMessage, PanelResponse, PanelState } from "../shared/panel-protocol";
import type { PermissionDecision } from "../shared/permission-contract";
import { isPanelState, panelError, presentStatus } from "./panel-client";
import { createPermissionCard } from "./permission-card";

function send(message: PanelMessage): Promise<PanelResponse> {
  return chrome.runtime.sendMessage(message) as Promise<PanelResponse>;
}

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

const root = document.getElementById("app");

async function refresh(): Promise<void> {
  if (!root) return;
  const response = await send({ type: "orba.getPanelState" });
  render(response);
}

function render(response: PanelResponse): void {
  if (!root) return;
  root.replaceChildren();
  const error = panelError(response);
  if (error || !isPanelState(response)) {
    root.append(
      el(
        "p",
        "status-line",
        `Something went wrong in the extension worker: ${error ?? "no response"}`,
      ),
    );
    return;
  }
  renderStatus(root, response);
  if (response.status.phase === "paired") {
    renderPermissions(root, response);
    renderActivity(root, response);
    renderChannel(root, response);
  }
  renderTabs(root, response);
}

function renderChannel(rootEl: HTMLElement, state: PanelState): void {
  const section = el("section", "panel-channel");
  section.append(el("h2", "", "Execution channel"));
  const { channel } = state;
  const line =
    channel.state === "connected"
      ? `Connected (epoch ${channel.epoch ?? "?"})${channel.halted ? " — stopped" : ""}${channel.inFlight > 0 ? ` — ${channel.inFlight} action(s) in flight` : ""}.`
      : "Not connected. Orba can only act in this browser while the execution channel is connected.";
  section.append(el("p", "perm-note", line));
  if (channel.state !== "connected") {
    const connect = el("button", "pair-action", "Connect execution channel");
    connect.type = "button";
    connect.addEventListener("click", () => {
      void send({ type: "orba.connectChannel" }).then(render);
    });
    section.append(connect);
  }
  const stop = el("button", "pair-action", "Stop this browser's in-flight actions");
  stop.type = "button";
  stop.addEventListener("click", () => {
    void send({ type: "orba.stopExecution" }).then(render);
  });
  section.append(stop);
  rootEl.append(section);
}

function renderStatus(rootEl: HTMLElement, state: PanelState): void {
  const section = el("section", "panel-status");
  section.append(el("h1", "", "Orba"));
  const presentation = presentStatus(state.status);
  section.append(el("h2", "status-heading", presentation.heading));
  section.append(el("p", "status-line", presentation.body));
  if (state.status.phase === "paired") {
    const identity = state.device
      ? `Device ${state.device.deviceId}${state.device.browser ? ` · ${state.device.browser}` : ""}${state.device.extensionVersion ? ` · v${state.device.extensionVersion}` : ""}`
      : `Device ${state.status.deviceId}`;
    section.append(el("p", "device-identity", identity));
    if (state.account) {
      section.append(el("p", "device-identity", `Account ${state.account.userId}`));
    }
    if (state.status.tokenExpiresAt) {
      section.append(
        el(
          "p",
          "device-identity",
          `Session refreshes automatically before ${new Date(state.status.tokenExpiresAt).toLocaleTimeString()}.`,
        ),
      );
    }
  }
  if (presentation.action === "pair") {
    const button = el("button", "pair-action", presentation.actionLabel ?? "Pair this browser");
    button.type = "button";
    button.addEventListener("click", () => {
      void send({ type: "orba.startPairing" }).then(render);
    });
    section.append(button);
  } else if (presentation.action === "disconnect") {
    const button = el(
      "button",
      "pair-action",
      presentation.actionLabel ?? "Disconnect this browser",
    );
    button.type = "button";
    button.addEventListener("click", () => {
      void send({ type: "orba.disconnectDevice" }).then(render);
    });
    section.append(button);
  }
  rootEl.append(section);
}

function renderPermissions(rootEl: HTMLElement, state: PanelState): void {
  const section = el("section", "panel-cards");
  section.append(el("h2", "", "Permission requests"));
  const decided = el("p", "decision-log");
  decided.setAttribute("aria-live", "polite");
  const onDecide = (requestId: string, decision: PermissionDecision): void => {
    void send({ type: "orba.decidePermission", requestId, decision }).then((response) => {
      const err = panelError(response);
      if (err) {
        decided.textContent = `That decision could not be sent: ${err}`;
        return;
      }
      render(response);
    });
  };
  if (state.permissions.length === 0) {
    section.append(el("p", "perm-note", "No permission requests right now."));
  }
  for (const request of state.permissions) {
    section.append(createPermissionCard(request, onDecide));
  }
  section.append(decided);
  rootEl.append(section);
}

function renderActivity(rootEl: HTMLElement, state: PanelState): void {
  const section = el("section", "panel-activity");
  section.append(el("h2", "", "Recent activity"));
  if (state.activity.length === 0) {
    section.append(
      el("p", "perm-note", "No recent runs in conversations with permission activity."),
    );
  }
  for (const run of state.activity) {
    const line = run.text ? `${run.status} — ${run.text}` : run.status;
    section.append(el("p", "activity-line", line));
  }
  rootEl.append(section);
}

function renderTabs(rootEl: HTMLElement, state: PanelState): void {
  const section = el("section", "panel-tabs");
  section.append(el("h2", "", "Tabs"));
  section.append(
    el(
      "p",
      "perm-note",
      "Default is deny: Orba can see or control a tab only after you authorize it, and only while it shows the origin you approved.",
    ),
  );

  section.append(el("h3", "", "Authorized"));
  if (state.tabs.length === 0) {
    section.append(el("p", "perm-note", "No tabs are authorized right now."));
  }
  for (const tab of state.tabs) {
    const row = el("p", "tab-row");
    row.append(
      document.createTextNode(
        tab.scope === "origin"
          ? `${tab.origin} (any tab, persistent)`
          : `${tab.origin} (tab ${tab.tabId}, ${tab.scope}) `,
      ),
    );
    const revoke = el("button", "tab-action", "Revoke");
    revoke.type = "button";
    revoke.addEventListener("click", () => {
      void send(
        tab.scope === "origin"
          ? { type: "orba.revokeOrigin", origin: tab.origin }
          : { type: "orba.revokeTab", tabId: tab.tabId },
      ).then(render);
    });
    row.append(revoke);
    section.append(row);
  }

  section.append(el("h3", "", "Open tabs"));
  if (state.openTabs.length === 0) {
    section.append(el("p", "perm-note", "No open tabs to authorize."));
  }
  for (const tab of state.openTabs) {
    const row = el("p", "tab-row");
    row.append(document.createTextNode(`${tab.title ? `${tab.title} — ` : ""}${tab.origin} `));
    for (const scope of ["once", "session", "origin"] as const) {
      const grant = el(
        "button",
        "tab-action",
        scope === "origin" ? "Always" : scope === "once" ? "Once" : "Session",
      );
      grant.type = "button";
      grant.addEventListener("click", () => {
        void send({ type: "orba.grantTab", tabId: tab.tabId, origin: tab.origin, scope }).then(
          render,
        );
      });
      row.append(grant);
    }
    section.append(row);
  }
  rootEl.append(section);
}

if (root) {
  void refresh();
}
