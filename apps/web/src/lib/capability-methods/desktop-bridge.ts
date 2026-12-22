import { findDesktopDevice, listDesktopDevices } from "../desktop-bridge-store";
import type { MethodCandidate, MethodSource, RouteRequest } from "./method-source";

/**
 * Rung 5 (device) reporter for the Desktop computer-use bridge
 * (core engine F1 design §1.2: rungs 4/5 are capability reporters
 * registered by the browser/Desktop surfaces when they exist —
 * this is that registration for Desktop).
 *
 * The candidate is enumerated from live substrate state only:
 * the desktop bridge device registry and the channel's presence
 * record. A registered device with a live channel (an open
 * stream, or protocol activity inside the presence window) is
 * `available`; a registered device with no live channel is
 * `requires_runtime` (the method exists but its runtime — the
 * user's desktop app — is not connected); no registered device
 * is `not_connected`. A revoked device is never a candidate:
 * revocation removes the method outright.
 *
 * The source only answers intents that name the desktop bridge
 * (tool / capability) or ask for the desktop location; every
 * other intent gets no candidate from this rung.
 */

export const DESKTOP_BRIDGE_TOOL = "desktop_bridge";
export const DESKTOP_BRIDGE_METHOD_ID = "device:desktop-bridge";
/** How long protocol activity keeps a device "present" without
 *  an open stream. The stream is the normal case; the window
 *  covers the client's reconnect gap. */
export const DESKTOP_PRESENCE_WINDOW_MS = 90_000;

export interface DesktopPresence {
  /** A stream is currently open for this identity + device. */
  streamOpen: boolean;
  /** Last protocol activity (report / ack / result / stream). */
  lastSeenAt: number | null;
}

/** Presence is supplied by the bridge channel hub; the store
 *  alone cannot know whether a stream is open. The default
 *  (no hub wired) reports no presence, so candidates come out
 *  `requires_runtime` rather than claiming a live desktop. */
export type DesktopPresenceLookup = (
  identity: { tenantId: string; userId: string },
  deviceId: string,
) => DesktopPresence;

const noPresence: DesktopPresenceLookup = () => ({ streamOpen: false, lastSeenAt: null });

export class DesktopBridgeMethodSource implements MethodSource {
  readonly rung = 5 as const;
  private readonly preferredDeviceId: string | undefined;
  private readonly presence: DesktopPresenceLookup;
  private readonly now: () => number;

  constructor(
    options: {
      deviceId?: string;
      presence?: DesktopPresenceLookup;
      now?: () => number;
    } = {},
  ) {
    this.preferredDeviceId = options.deviceId;
    this.presence = options.presence ?? noPresence;
    this.now = options.now ?? (() => Date.now());
  }

  async enumerate(req: RouteRequest): Promise<MethodCandidate[]> {
    const intent = req.intent;
    const addressed =
      intent.tool === DESKTOP_BRIDGE_TOOL ||
      intent.capability === DESKTOP_BRIDGE_TOOL ||
      intent.location === "desktop";
    if (!addressed) return [];

    const identity = req.identity;
    const base = {
      rung: 5 as const,
      provider: "device" as const,
      methodId: DESKTOP_BRIDGE_METHOD_ID,
      label: "Orba Desktop (computer use)",
      tool: DESKTOP_BRIDGE_TOOL,
    };

    if (this.preferredDeviceId) {
      const device = findDesktopDevice(identity, this.preferredDeviceId);
      if (!device || device.revokedAt) {
        return [
          {
            ...base,
            status: "not_connected",
            statusReason: device
              ? "the named desktop was revoked"
              : "the named desktop is not registered for this account",
            connectionId: this.preferredDeviceId,
          },
        ];
      }
      return [
        {
          ...base,
          ...this.statusFor(identity, device.deviceId, device.lastSeenAt),
          connectionId: device.deviceId,
        },
      ];
    }

    const devices = listDesktopDevices(identity).filter((device) => !device.revokedAt);
    if (!devices.length) {
      return [
        {
          ...base,
          status: "not_connected",
          statusReason: "no desktop app is registered for this account",
        },
      ];
    }
    // One candidate: the most promising device (live channel
    // first, then most recently seen). The router ranks within
    // a rung by reliability; across devices the channel state
    // is the honest signal.
    const evaluated = devices.map((device) => ({
      device,
      status: this.statusFor(identity, device.deviceId, device.lastSeenAt),
    }));
    evaluated.sort((a, b) => {
      const rank = (s: MethodCandidate["status"]) => (s === "available" ? 0 : 1);
      return (
        rank(a.status.status) - rank(b.status.status) || b.device.lastSeenAt - a.device.lastSeenAt
      );
    });
    const top = evaluated[0];
    return [{ ...base, ...top.status, connectionId: top.device.deviceId }];
  }

  private statusFor(
    identity: { tenantId: string; userId: string },
    deviceId: string,
    registryLastSeenAt: number,
  ): { status: MethodCandidate["status"]; statusReason?: string } {
    const presence = this.presence(identity, deviceId);
    const lastSeen = Math.max(registryLastSeenAt, presence.lastSeenAt ?? 0);
    if (presence.streamOpen || this.now() - lastSeen <= DESKTOP_PRESENCE_WINDOW_MS) {
      return { status: "available" };
    }
    return {
      status: "requires_runtime",
      statusReason: "the desktop app is registered but not connected",
    };
  }
}
