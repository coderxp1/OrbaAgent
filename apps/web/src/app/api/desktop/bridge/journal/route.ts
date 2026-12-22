import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { gateDesktopDevice, submitBridgeJournalSync } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/journal — the desktop's journal
 * outbox sync ({deviceId, entries}). Entries are the client's
 * redacted summaries (design §7), stored once per (device,
 * client seq): a re-sent batch is answered from the journal,
 * never duplicated. This is the synced read path the F3 audit
 * model projects for the desktop_bridge source.
 */
export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const rejection = authorize(identity, mode, request);
  if (rejection) return rejection;
  if (!identity.authenticated) return unauthorizedResponse();
  const caller = { tenantId: identity.tenantId, userId: identity.userId };

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid JSON body", code: "BAD_REQUEST" }, { status: 400 });
  }
  const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
  if (!deviceId) {
    return Response.json({ error: "Missing deviceId", code: "BAD_REQUEST" }, { status: 400 });
  }
  const gate = gateDesktopDevice(caller, deviceId);
  if (!gate.ok) {
    return Response.json(
      { error: "This desktop is not an active bridge device for the account", code: gate.reason },
      { status: 403 },
    );
  }
  const entries = Array.isArray(body.entries) ? body.entries : [];
  const outcome = submitBridgeJournalSync(caller, deviceId, entries as never[]);
  return Response.json({ accepted: outcome.accepted, duplicates: outcome.duplicates });
}
