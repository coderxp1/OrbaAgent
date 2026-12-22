import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { createDesktopBridgeTask } from "@/lib/desktop-bridge";
import { type BridgeTaskStatus, listBridgeTasks } from "@/lib/desktop-bridge-store";

/**
 * /api/desktop/bridge/tasks — the task lifecycle surface.
 *
 * POST creates a task through the capability router (F1): the
 * rung-5 Desktop reporter enumerates the method from live
 * device/channel state, the denied-means-denied filter applies,
 * and only a routed outcome creates a task. A router denial
 * creates nothing (403); a desktop that is not connected yields
 * needs_authorization (409) — connecting/authorizing the
 * desktop is the outstanding step, and no task exists meanwhile.
 * The task token is returned exactly once, in this response.
 *
 * GET lists the caller's bridge tasks.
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
  const conversationId = typeof body.conversationId === "string" ? body.conversationId : "";
  const profile = typeof body.profile === "string" ? body.profile : "";
  const summary = typeof body.summary === "string" ? body.summary : "";
  if (!conversationId || !profile || !summary || !Array.isArray(body.steps)) {
    return Response.json(
      { error: "Missing conversationId, profile, summary or steps", code: "BAD_REQUEST" },
      { status: 400 },
    );
  }
  const result = await createDesktopBridgeTask({
    identity: caller,
    deviceId: typeof body.deviceId === "string" ? body.deviceId : undefined,
    conversationId,
    runId: typeof body.runId === "string" ? body.runId : undefined,
    profile,
    summary,
    steps: body.steps as never[],
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    grantScope: Array.isArray(body.grantScope)
      ? (body.grantScope.filter((scope) => typeof scope === "string") as string[])
      : undefined,
  });
  if (!result.created) {
    const status =
      result.outcome === "denied"
        ? 403
        : result.outcome === "grant_scope_exceeded"
          ? 422
          : result.outcome === "invalid"
            ? 400
            : 409;
    return Response.json(
      {
        error: result.reason,
        code: result.outcome,
        outcome: result.outcome,
        decisionId: result.decisionId ?? null,
        refusedScopes: result.refusedScopes ?? undefined,
      },
      { status },
    );
  }
  return Response.json(
    { task: result.task, taskToken: result.taskToken, duplicate: result.duplicate },
    { status: result.duplicate ? 200 : 201 },
  );
}

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const rejection = authorize(identity, mode, request);
  if (rejection) return rejection;
  if (!identity.authenticated) return unauthorizedResponse();
  const caller = { tenantId: identity.tenantId, userId: identity.userId };

  const url = new URL(request.url);
  const deviceId = url.searchParams.get("deviceId") ?? undefined;
  const status = (url.searchParams.get("status") ?? undefined) as BridgeTaskStatus | undefined;
  const tasks = listBridgeTasks(caller, { deviceId, status });
  return Response.json({ tasks });
}
