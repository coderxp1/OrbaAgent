/**
 * Service-worker core — the testable wiring behind the thin
 * service-worker.ts entry point.
 *
 * Owns the pairing manager, the authorized-tab registry (the single
 * source of truth for tab scope — the panel renders it, granting
 * and revoking happen here) and the command channel client, and
 * answers:
 *  - panel messages (shared/panel-protocol.ts): state reads,
 *    pairing start, permission decisions, self-revoke, tab
 *    grant/revoke, channel connect/stop. Responses are views only —
 *    the device token is never placed in a message payload, in
 *    either direction;
 *  - the externally-connectable grant hand-off from the pairing
 *    callback page (design §3.4a), which arrives as an external
 *    message carrying only the one-time code.
 */

import { CommandReceiver } from "../shared/command-protocol";
import type {
  GrantHandoffMessage,
  GrantHandoffResponse,
  PanelMessage,
  PanelResponse,
  PanelState,
} from "../shared/panel-protocol";
import { ChannelClient, type CommandTransport } from "./channel-client";
import { ClientJournal } from "./client-journal";
import { TabCommandExecutor } from "./command-executor";
import { PairingManager, type PairingDeps } from "./pairing";
import { PollCommandTransport } from "./poll-transport";
import { TabRegistry, type TabGrantScope } from "./tab-registry";
import type { TabsPort } from "./tabs-port";

export interface WorkerExtras {
  /** Tab metadata + content-script delivery (service-worker wires chrome.tabs). */
  tabsPort?: TabsPort;
  /**
   * Inbound envelope delivery for the command channel. Tests
   * inject a manual transport; production injects nothing and the
   * core builds the poll transport (slice 6) from the pairing
   * session's channel API.
   */
  transport?: CommandTransport;
  now?: () => number;
}

const GRANT_SCOPES: ReadonlySet<string> = new Set(["once", "session", "origin"]);

export class WorkerCore {
  readonly pairing: PairingManager;
  readonly registry = new TabRegistry();
  readonly journal: ClientJournal;
  private receiver: CommandReceiver | null = null;
  private channel: ChannelClient | null | undefined = undefined;

  constructor(
    private readonly deps: PairingDeps,
    private readonly extras: WorkerExtras = {},
  ) {
    this.pairing = new PairingManager(deps);
    this.journal = new ClientJournal(extras.now ?? deps.now);
  }

  /** The command receiver stays epoch-less (fail-closed) until the channel transport pairs it. */
  async commandReceiver(): Promise<CommandReceiver> {
    if (!this.receiver) {
      const now = this.extras.now ?? this.deps.now;
      this.receiver = new CommandReceiver({
        deviceId: await this.pairing.currentDeviceId(),
        ...(now ? { now } : {}),
      });
    }
    return this.receiver;
  }

  /**
   * The command channel client, built lazily from the pairing
   * session's channel-capable API. Null when the worker was built
   * without a tabs port, the API has no channel surface (test
   * fakes), or no delivery transport exists — the panel then
   * renders the channel as disconnected rather than pretending.
   *
   * The production transport is the poll transport (slice 6),
   * built here rather than in the service worker because it rides
   * the pairing session's own API client: the same token closure,
   * and a poll 401 clears local state through the pairing
   * manager's slice-3 revocation path.
   */
  async channelClient(): Promise<ChannelClient | null> {
    if (this.channel !== undefined) return this.channel;
    const api = this.pairing.channelApi();
    if (!api || !this.extras.tabsPort) {
      this.channel = null;
      return null;
    }
    const transport =
      this.extras.transport ??
      (api.channelPoll
        ? new PollCommandTransport({
            poll: (waitMs) => api.channelPoll!(waitMs),
            onUnauthorized: () => this.pairing.handleUnauthorized(),
          })
        : null);
    if (!transport) {
      this.channel = null;
      return null;
    }
    this.channel = new ChannelClient({
      api,
      signResult: this.deps.keys.sign,
      executor: new TabCommandExecutor(this.registry, this.extras.tabsPort, this.journal),
      journal: this.journal,
      transport,
      receiver: await this.commandReceiver(),
      ...(this.extras.now ? { now: this.extras.now } : {}),
    });
    return this.channel;
  }

  private async panelState(): Promise<PanelState> {
    const data = await this.pairing.panelData();
    const openTabs = this.extras.tabsPort
      ? await this.extras.tabsPort.listOpenTabs().catch(() => [])
      : [];
    const channel = await this.channelClient();
    const status = channel?.status();
    return {
      ...data,
      tabs: this.registry.listAuthorized(),
      openTabs,
      channel: {
        state: status?.state ?? "disconnected",
        epoch: status?.epoch ?? null,
        halted: status?.halted ?? false,
        inFlight: status?.inFlight.length ?? 0,
      },
    };
  }

  async handlePanelMessage(message: unknown): Promise<PanelResponse | undefined> {
    if (typeof message !== "object" || message === null) return undefined;
    const type = (message as { type?: unknown }).type;
    try {
      switch (type) {
        case "orba.getPanelState":
          return await this.panelState();
        case "orba.startPairing":
          await this.pairing.startPairing();
          return await this.panelState();
        case "orba.decidePermission": {
          const { requestId, decision } = message as Extract<
            PanelMessage,
            { type: "orba.decidePermission" }
          >;
          if (typeof requestId !== "string" || typeof decision !== "string") {
            return { error: "invalid decision message" };
          }
          await this.pairing.decide(requestId, decision);
          return await this.panelState();
        }
        case "orba.disconnectDevice":
          (await this.channelClient())?.stopAll("device-disconnected");
          await this.pairing.disconnect();
          this.registry.clearVolatile();
          return await this.panelState();
        case "orba.listAuthorizedTabs":
          return { tabs: this.registry.listAuthorized() };
        case "orba.grantTab": {
          const { tabId, origin, scope } = message as Extract<
            PanelMessage,
            { type: "orba.grantTab" }
          >;
          if (
            typeof tabId !== "number" ||
            typeof origin !== "string" ||
            origin.length === 0 ||
            typeof scope !== "string" ||
            !GRANT_SCOPES.has(scope)
          ) {
            return { error: "invalid grant message" };
          }
          // The grant binds to the origin the tab actually shows,
          // verified against the worker's own tab view — a panel
          // message naming some other origin for this tab grants
          // nothing.
          if (scope !== "origin" && this.extras.tabsPort) {
            const tab = await this.extras.tabsPort.getTab(tabId).catch(() => null);
            if (!tab || tab.origin !== origin) {
              return { error: "tab origin mismatch" };
            }
          }
          this.registry.approve(tabId, origin, scope as TabGrantScope);
          this.journal.add("tab-granted", { tabId, origin, detail: scope });
          return await this.panelState();
        }
        case "orba.revokeTab": {
          const { tabId } = message as Extract<PanelMessage, { type: "orba.revokeTab" }>;
          if (typeof tabId !== "number") return { error: "invalid revoke message" };
          this.registry.revokeTab(tabId);
          this.journal.add("tab-revoked", { tabId });
          return await this.panelState();
        }
        case "orba.revokeOrigin": {
          const { origin } = message as Extract<PanelMessage, { type: "orba.revokeOrigin" }>;
          if (typeof origin !== "string" || origin.length === 0) {
            return { error: "invalid revoke message" };
          }
          this.registry.revokeOrigin(origin);
          this.journal.add("origin-revoked", { origin });
          return await this.panelState();
        }
        case "orba.connectChannel": {
          const channel = await this.channelClient();
          if (!channel) return { error: "channel unavailable" };
          await channel.connect();
          return await this.panelState();
        }
        case "orba.stopExecution": {
          const channel = await this.channelClient();
          channel?.stopAll("panel-stop");
          return await this.panelState();
        }
        default:
          return undefined;
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : "worker error" };
    }
  }

  async handleExternalMessage(message: unknown): Promise<GrantHandoffResponse | undefined> {
    if (typeof message !== "object" || message === null) return undefined;
    const candidate = message as Partial<GrantHandoffMessage>;
    if (candidate.type !== "orba.grant" || typeof candidate.code !== "string") return undefined;
    const status = await this.pairing.handleGrantCode(candidate.code);
    return { ok: status.phase === "paired", phase: status.phase };
  }
}
