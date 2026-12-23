import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceChannelTracker } from "@/lib/auth/device-channel";
import { getDeviceStore } from "@/lib/auth/device-store";
import { jsonError } from "@/lib/auth/flows";

/**
 * Channel message submission: acknowledgements, result envelopes
 * and client protocol-error reports (design §4.2/§4.3, decision
 * R3.2/T14; reports added slice 5).
 *
 * Bearer + `channel` scope authenticates the transport; the result
 * envelope's own device-key signature — verified by the tracker
 * against the registered key before anything is journaled — is the
 * proof-of-possession for result submission (R3.2), so results are
 * not double-signed with the HTTP PoP envelope. Rejections are
 * journaled as protocol errors by the tracker and counted as
 * compromise signals where the decision requires it.
 *
 * A `rejection` report is the device saying its receiver refused an
 * envelope (replay, seq regression, expiry, unauthorized tab). Like
 * an ack it rides the bearer-authenticated transport unsigned — it
 * claims no outcome, so there is nothing for a signature to protect;
 * the tracker journals it as a protocol error and the named command
 * stays open.
 */

const ROUTE = "/api/device/channel/results";

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    kind?: unknown;
    ack?: unknown;
    envelope?: unknown;
    signature?: unknown;
    report?: unknown;
  } | null;
  const auth = await authenticateDeviceRequest(request, {
    scope: "channel",
    route: ROUTE,
    action: "channel.message",
  });
  if (!auth.ok) return auth.response;
  const tracker = getDeviceChannelTracker(getDeviceStore());
  if (body?.kind === "ack") {
    const outcome = tracker.submitAck(auth.device.deviceId, body.ack);
    if (outcome.accepted) return Response.json({ recorded: true, duplicate: outcome.duplicate });
    return Response.json({ recorded: false, reason: outcome.reason }, { status: 409 });
  }
  if (body?.kind === "result") {
    if (typeof body.signature !== "string" || !body.signature)
      return jsonError(400, "INVALID_SIGNATURE", "A device signature is required");
    const outcome = tracker.submitResult(auth.device.deviceId, body.envelope, body.signature);
    if (outcome.accepted)
      return Response.json({
        recorded: true,
        duplicate: outcome.duplicate,
        ...(outcome.late ? { late: true } : {}),
      });
    if (outcome.reason === "bad-signature")
      return Response.json({ recorded: false, reason: outcome.reason }, { status: 403 });
    return Response.json({ recorded: false, reason: outcome.reason }, { status: 409 });
  }
  if (body?.kind === "rejection") {
    const outcome = tracker.submitRejectionReport(auth.device.deviceId, body.report);
    if (outcome.accepted) return Response.json({ recorded: true });
    return Response.json({ recorded: false, reason: outcome.reason }, { status: 409 });
  }
  return jsonError(400, "INVALID_MESSAGE", "kind must be ack, result or rejection");
}
