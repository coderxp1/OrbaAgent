import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { ChangeReviewManager } from "@orbaagent/agent-runtime";
import { NextResponse } from "next/server";

export async function GET(request: Request) {
  try {
    const { identity, mode } = await resolveRequestIdentity(request);
    const unauthenticated = authorize(identity, mode, request);
    if (unauthenticated) return unauthenticated;
    if (!identity.authenticated) return unauthorizedResponse();
    const { searchParams } = new URL(request.url);
    const agentRunId = searchParams.get("agentRunId") || undefined;
    const manager = ChangeReviewManager.getInstance();
    if (agentRunId && !manager.ownsRun(agentRunId, identity))
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    const changes = manager.getChangesForCaller(identity, agentRunId);
    return NextResponse.json({ success: true, changes });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const { identity, mode } = await resolveRequestIdentity(request);
    const unauthenticated = authorize(identity, mode, request);
    if (unauthenticated) return unauthenticated;
    if (!identity.authenticated) return unauthorizedResponse();
    const body = (await request.json()) as {
      action: "accept" | "reject" | "accept_all" | "reject_all";
      changeId?: string;
      agentRunId?: string;
    };

    if (!body || !body.action) {
      return NextResponse.json({ error: "Missing action in request body" }, { status: 400 });
    }

    const manager = ChangeReviewManager.getInstance();
    const runId = body.agentRunId;
    if (typeof runId !== "string" || !runId)
      return NextResponse.json({ error: "agentRunId is required" }, { status: 400 });
    if (!manager.ownsRun(runId, identity))
      return NextResponse.json({ error: "Not found" }, { status: 404 });

    let success = false;

    // Use the registered run workspace, never a global override.
    const workspaceDir = undefined;

    if (body.action === "accept" && body.changeId && runId) {
      success = manager.acceptChange(runId, body.changeId);
    } else if (body.action === "reject" && body.changeId && runId) {
      success = await manager.revertChange(runId, body.changeId, workspaceDir);
    } else if (body.action === "accept_all") {
      success = runId ? manager.acceptAll(runId) : true;
    } else if (body.action === "reject_all") {
      success = runId ? await manager.revertAll(runId, workspaceDir) : true;
    } else {
      return NextResponse.json({ error: "Invalid action or parameters" }, { status: 400 });
    }

    const changes = manager.getChangesForCaller(identity, runId);
    if (!success)
      return NextResponse.json(
        { error: "Change unavailable or modified since review", changes },
        { status: 409 },
      );
    return NextResponse.json({ success, changes });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
