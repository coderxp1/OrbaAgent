import {
  createPlatformMcpKey,
  hasPlatformMcpKey,
  revokePlatformMcpKey,
} from "@/lib/auth/mcp-keys";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";

export const dynamic = "force-dynamic";

/**
 * Owner-only management of the platform MCP connection key (paul,
 * 2026-12-08). The key belongs to the platform, not to any user:
 * it authenticates the Langdock workspace's Orba Execution
 * connection, and execution through it additionally requires a
 * per-run token bound to the requesting user and conversation.
 * The key value is returned exactly once, by POST, to the owner's
 * own session — it is never logged and never leaves this response.
 */
async function requireOwner(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated)
    return Response.json({ error: "Authentication required" }, { status: 401 });
  const stageUser = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const principal = getWebHubRuntime().principal(identity.tenantId, identity.userId);
  const isStageOwner = stageUser !== undefined && identity.tenantId === stageUser && identity.userId === stageUser;
  if (!principal.administrator && !isStageOwner)
    return Response.json({ error: "Administrator access required" }, { status: 403 });
  return null;
}

export async function GET(request: Request) {
  const denied = await requireOwner(request);
  if (denied) return denied;
  try {
    return Response.json({ exists: hasPlatformMcpKey() });
  } catch {
    return Response.json({ error: "MCP key storage is unavailable" }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const denied = await requireOwner(request);
  if (denied) return denied;
  try {
    const created = createPlatformMcpKey();
    if (!created)
      return Response.json(
        { error: "A platform key already exists. Revoke it before creating a new one." },
        { status: 409 },
      );
    const platformKey = created.token;
    return Response.json({ platformKey });
  } catch {
    return Response.json({ error: "MCP key storage is unavailable" }, { status: 503 });
  }
}

export async function DELETE(request: Request) {
  const denied = await requireOwner(request);
  if (denied) return denied;
  try {
    revokePlatformMcpKey();
    return Response.json({ revoked: true });
  } catch {
    return Response.json({ error: "MCP key storage is unavailable" }, { status: 503 });
  }
}
