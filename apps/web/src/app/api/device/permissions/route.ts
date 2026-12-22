import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceStore } from "@/lib/auth/device-store";
import { jsonError, rateLimited } from "@/lib/auth/flows";
import { getChatRunStore } from "@/lib/chat-runs";
import {
  dispatchPermissionRequest,
  notePermissionDeniedIfRunEnded,
} from "@/lib/permission-resumption";
import {
  countPendingPermissionRequestsByConversation,
  decidePermissionRequest,
  getPermissionRequest,
  listPermissionRequests,
  type PermissionDecision,
  type PermissionRequestRecord,
} from "@/lib/permissions-store";

/**
 * Device-family mirror of /api/chat/permissions (EXTENSION-AUTH-
 * DECISION M2/R2.3). Same underlying store, same decision semantics,
 * same serialization — but authenticated ONLY by a device token
 * (scope `permissions.read` for GET, `permissions.decide` + device
 * proof-of-possession for POST). The web route keeps cookie/API-key
 * auth and never sees a device bearer; this route never sees a
 * cookie (R2.4). Unlike the web GET, this read does not run the
 * resumption sweep: the panel is a renderer of stored state, and the
 * sweeps remain a web-conversation behavior. Decisions, however, take
 * effect exactly as web decisions do, dispatch included.
 */

const ROUTE = "/api/device/permissions";
const DECISIONS: PermissionDecision[] = ["allow_once", "always_allow", "deny_once", "always_deny"];

function runState(record: PermissionRequestRecord): "active" | "ended" | "unknown" {
  if (!record.runId) return "unknown";
  try {
    const run = getChatRunStore()
      ?.listForConversation(record.conversationId, record.tenantId, record.userId)
      .find((entry) => entry.runId === record.runId);
    if (!run) return "unknown";
    return run.status === "running" ? "active" : "ended";
  } catch {
    return "unknown";
  }
}

function serialize(record: PermissionRequestRecord) {
  return {
    id: record.id,
    tool: record.tool,
    summary: record.summary,
    status: record.status,
    decision: record.decision,
    createdAt: record.createdAt,
    decidedAt: record.decidedAt,
    runState: runState(record),
    expiresAt: record.expiresAt,
    dispatchStatus: record.dispatchStatus,
    dispatchOutcome: record.dispatchOutcome,
  };
}

export async function GET(request: Request) {
  const auth = await authenticateDeviceRequest(request, {
    scope: "permissions.read",
    route: ROUTE,
    action: "permissions.list",
  });
  if (!auth.ok) return auth.response;
  const url = new URL(request.url);
  const scoped = { tenantId: auth.identity.tenantId, userId: auth.identity.userId };
  if (url.searchParams.get("counts") === "1") {
    return Response.json({ counts: countPendingPermissionRequestsByConversation(scoped) });
  }
  const conversationId = url.searchParams.get("c") ?? "";
  if (conversationId && !/^session_[0-9]{13}$/.test(conversationId)) {
    return jsonError(400, "INVALID_CONVERSATION", "A valid conversation id is required");
  }
  const requests = listPermissionRequests(scoped, {
    ...(conversationId ? { conversationId } : {}),
    limit: 30,
  });
  getDeviceStore().recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: auth.claims.tokenId,
      scope: "permissions.read",
      route: ROUTE,
      action: "permissions.list",
      outcome: "ok",
    },
    Date.now(),
  );
  return Response.json({ requests: requests.map(serialize) });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    requestId?: unknown;
    decision?: unknown;
  } | null;
  const auth = await authenticateDeviceRequest(request, {
    scope: "permissions.decide",
    pop: true,
    body: (body ?? {}) as Record<string, unknown>,
    route: ROUTE,
    action: "permissions.decide",
  });
  if (!auth.ok) return auth.response;
  // R5.2: decisions are capped per device, not only per IP.
  if (rateLimited(`device-decisions:${auth.device.deviceId}`, 120, 60 * 60_000))
    return jsonError(429, "RATE_LIMITED", "Too many permission decisions");
  const requestId = typeof body?.requestId === "string" ? body.requestId : "";
  const decision = DECISIONS.includes(body?.decision as PermissionDecision)
    ? (body?.decision as PermissionDecision)
    : null;
  if (!requestId || !decision) {
    return jsonError(400, "INVALID_DECISION", "requestId and a valid decision are required");
  }
  const scoped = { tenantId: auth.identity.tenantId, userId: auth.identity.userId };
  const existing = getPermissionRequest(scoped, requestId);
  if (!existing) return jsonError(404, "NOT_FOUND", "Request not found");
  if (existing.status !== "pending") {
    return Response.json(
      {
        error:
          existing.status === "expired"
            ? "This request has expired — the decision was not recorded."
            : "This request has already been decided.",
        request: serialize(existing),
      },
      { status: 409 },
    );
  }
  const updated = decidePermissionRequest(scoped, requestId, decision);
  if (!updated) return jsonError(404, "NOT_FOUND", "Request not found");
  if (updated.decision !== decision) {
    return Response.json(
      {
        error:
          updated.status === "expired"
            ? "This request has expired — the decision was not recorded."
            : "This request has already been decided.",
        request: serialize(updated),
      },
      { status: 409 },
    );
  }
  getDeviceStore().recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: auth.claims.tokenId,
      scope: "permissions.decide",
      route: ROUTE,
      action: "permissions.decide",
      popOutcome: "verified",
      outcome: decision,
      detail: `request=${updated.id} tool=${updated.tool}`,
    },
    Date.now(),
  );
  if (decision === "allow_once" || decision === "always_allow") {
    void dispatchPermissionRequest(scoped, requestId).catch(() => {});
  } else {
    try {
      notePermissionDeniedIfRunEnded(scoped, requestId);
    } catch {}
  }
  return Response.json({ request: serialize(updated) });
}
