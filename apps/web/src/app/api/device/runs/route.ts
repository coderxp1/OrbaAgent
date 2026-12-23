import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceStore } from "@/lib/auth/device-store";
import { jsonError } from "@/lib/auth/flows";
import { getChatRunStore } from "@/lib/chat-runs";

/**
 * Device-family mirror of GET /api/chat/runs (M2/R2.3): the panel's
 * activity read over the same durable run journal, authenticated only
 * by a device token with scope `runs.read`. Read-only: unlike the web
 * route it triggers no resumption or permission sweep — the journal
 * is rendered, not driven, from the panel.
 */

const ROUTE = "/api/device/runs";

export async function GET(request: Request) {
  const auth = await authenticateDeviceRequest(request, {
    scope: "runs.read",
    route: ROUTE,
    action: "runs.list",
  });
  if (!auth.ok) return auth.response;
  const conversationId = new URL(request.url).searchParams.get("conversationId") ?? "";
  if (!conversationId) return jsonError(400, "INVALID_CONVERSATION", "conversationId is required");
  const store = getChatRunStore();
  if (!store) return Response.json({ runs: [] });
  const runs = store.listForConversation(
    conversationId,
    auth.identity.tenantId,
    auth.identity.userId,
  );
  getDeviceStore().recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: auth.claims.tokenId,
      scope: "runs.read",
      route: ROUTE,
      action: "runs.list",
      outcome: "ok",
    },
    Date.now(),
  );
  return Response.json({
    runs: runs.map((run) => ({
      runId: run.runId,
      traceId: run.traceId,
      status: run.status,
      text: run.text,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      ...(run.trace ? { trace: run.trace } : {}),
      ...(run.result ? { result: run.result } : {}),
    })),
  });
}
