import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { gateDesktopDevice, submitBridgeResult } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/result — one step's outcome
 * ({deviceId, taskId, stepIndex, idempotencyKey, outcome,
 * summary, data}). Recorded exactly once per step: a duplicate
 * submission is answered from the journal with the recorded
 * outcome. Results for unknown tasks and for stopped/revoked
 * tasks are refused (409) and journaled — the client's outbox
 * sync carries its own journal either way, so a refusal here
 * never loses the client's record.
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
  const result = submitBridgeResult(caller, deviceId, {
    taskId: typeof body.taskId === "string" ? body.taskId : "",
    stepIndex: typeof body.stepIndex === "number" ? body.stepIndex : -1,
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : null,
    outcome: typeof body.outcome === "string" ? body.outcome : "",
    summary: typeof body.summary === "string" ? body.summary : "",
    data: body.data ?? null,
  });
  if (!result.accepted) {
    return Response.json(
      { error: `Result refused: ${result.reason}`, code: result.reason },
      { status: 409 },
    );
  }
  return Response.json({
    accepted: true,
    duplicate: result.duplicate,
    outcome: result.result.outcome,
    late: result.result.late,
  });
}
