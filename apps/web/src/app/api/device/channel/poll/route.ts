import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import {
  getDeviceChannelTracker,
  MAX_POLL_WAIT_MS,
} from "@/lib/auth/device-channel";
import { getDeviceStore } from "@/lib/auth/device-store";
import { jsonError } from "@/lib/auth/flows";

/**
 * Command delivery: device-authenticated long-poll (slice 5).
 *
 * Why long-poll and not WSS: the device family is plain HTTP route
 * handlers — this app has no custom server and no WebSocket
 * infrastructure, and every other family member authenticates per
 * request through `authenticateDeviceRequest`. A poll keeps that
 * discipline intact: the bearer, the `channel` scope and the device
 * registry row (R4.1 — consulted on EVERY request, so revocation is
 * immediate) are re-checked on each poll, and the tracker re-reads
 * the registry while a poll waits, so a mid-wait revocation ends
 * the poll promptly and the response below re-checks the row before
 * answering. R7.3 names WSS as the design's channel transport; this
 * route is the delivery mechanism the current deployment shape
 * supports, and the upgrade handshake's epoch discipline is
 * unchanged by it. (Decision amendment for the WSS question is a
 * security-review item, recorded in the slice report.)
 *
 * Delivery semantics: the response carries the device's pending
 * envelopes in epoch/seq order. Delivery marks NOTHING executed —
 * a command leaves the pending set only when a signature-verified
 * result closes it — so a later poll re-delivers an unanswered
 * envelope verbatim, and the client's receiver answers the
 * re-delivery from its outcome cache or in-flight state instead of
 * executing twice.
 *
 * `wait` is the long-poll budget in milliseconds (default 0 =
 * immediate snapshot), capped at MAX_POLL_WAIT_MS.
 */

const ROUTE = "/api/device/channel/poll";

export async function GET(request: Request) {
  const auth = await authenticateDeviceRequest(request, {
    scope: "channel",
    route: ROUTE,
    action: "channel.poll",
  });
  if (!auth.ok) return auth.response;

  const rawWait = Number(new URL(request.url).searchParams.get("wait") ?? "0");
  const waitMs = Number.isFinite(rawWait)
    ? Math.max(0, Math.min(Math.trunc(rawWait), MAX_POLL_WAIT_MS))
    : 0;

  const store = getDeviceStore();
  const tracker = getDeviceChannelTracker(store);
  const result = await tracker.pollCommands(auth.device.deviceId, { timeoutMs: waitMs });

  // The wait may have spanned a revocation: the registry row decides
  // again before anything is handed over (R4.1).
  const device = store.getDevice(auth.device.deviceId);
  if (!device || device.state !== "active" || !result.deviceActive)
    return jsonError(401, "UNAUTHENTICATED", "Authentication required");

  return Response.json(
    {
      sessionOpen: result.sessionOpen,
      epoch: tracker.currentEpoch(auth.device.deviceId),
      commands: result.envelopes,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
