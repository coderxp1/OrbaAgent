import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceStore } from "@/lib/auth/device-store";
import { jsonError } from "@/lib/auth/flows";
import { cancelRegisteredRun, getChatRunStore } from "@/lib/chat-runs";

/**
 * Device-family mirror of POST /api/chat/runs (run cancel, M2/R2.3).
 * State-changing, so it requires scope `runs.cancel` AND device
 * proof-of-possession (R3.2). Scoped to the caller's own journal:
 * a run id alone grants nothing, exactly as on the web route.
 */

const ROUTE = "/api/device/runs/cancel";

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    runId?: unknown;
    traceId?: unknown;
  } | null;
  const auth = await authenticateDeviceRequest(request, {
    scope: "runs.cancel",
    pop: true,
    body: (body ?? {}) as Record<string, unknown>,
    route: ROUTE,
    action: "runs.cancel",
  });
  if (!auth.ok) return auth.response;
  const store = getChatRunStore();
  if (!store) return jsonError(503, "RUNS_UNAVAILABLE", "Run journal unavailable");
  let runId = typeof body?.runId === "string" ? body.runId : undefined;
  if (!runId && typeof body?.traceId === "string") {
    runId = store.getByTrace(body.traceId, auth.identity.tenantId, auth.identity.userId)?.runId;
  }
  if (!runId) return jsonError(404, "NOT_FOUND", "Run not found");
  const cancelled = cancelRegisteredRun(runId);
  if (cancelled) store.finish(runId, "cancelled");
  getDeviceStore().recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: auth.claims.tokenId,
      scope: "runs.cancel",
      route: ROUTE,
      action: "runs.cancel",
      popOutcome: "verified",
      outcome: cancelled ? "cancelled" : "not-running",
      detail: `run=${runId}`,
    },
    Date.now(),
  );
  return Response.json({ runId, cancelled });
}
