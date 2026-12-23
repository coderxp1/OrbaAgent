import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { defaultPolicyMode } from "@/lib/permissions";
import {
  type PolicyMode,
  listPermissionRequests,
  listToolPolicies,
  setToolPolicy,
} from "@/lib/permissions-store";
import { SOCIAL_PLATFORMS } from "@/lib/social-intents";
import {
  listSocialPublishPolicies,
  revokeSocialPublishPoliciesForAccount,
  revokeSocialPublishPolicy,
} from "@/lib/social-publish-store";
import { groupSocialPolicyViews } from "@/lib/social-settings";

/**
 * Settings → Permissions (paul, 2026-12-08): the standing
 * per-tool policies the in-conversation cards establish, the
 * audit history of requests and decisions, and revocation —
 * setting a policy back to its default removes the stored row.
 */

const TOOLS: Array<{ tool: string; label: string; modes: PolicyMode[] | null; note: string }> = [
  {
    tool: "project_run_command",
    label: "Run commands",
    modes: ["allow", "ask_destructive", "ask", "deny"],
    note: "Commands run as root inside your isolated execution workspace. The default asks only when a command looks destructive.",
  },
  {
    tool: "project_patch_file",
    label: "Edit files",
    modes: ["allow", "ask", "deny"],
    note: "Exact-match edits to files inside the project workspace.",
  },
  {
    tool: "delegate_task",
    label: "Delegate to another Orba agent",
    modes: null,
    note: "Delegation starts from your own request in chat, so it is not gated here. Video delegations render through HeyGen under your instruction.",
  },
  {
    tool: "project_list_files",
    label: "List files",
    modes: null,
    note: "Read-only. Always allowed.",
  },
  {
    tool: "project_read_file",
    label: "Read files",
    modes: null,
    note: "Read-only. Always allowed.",
  },
];

const MODES: PolicyMode[] = ["allow", "ask_destructive", "ask", "deny"];

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  const stored = new Map(listToolPolicies(scope).map((policy) => [policy.tool, policy]));
  const history = listPermissionRequests(scope, { limit: 30 }).map((record) => ({
    id: record.id,
    tool: record.tool,
    summary: record.summary,
    status: record.status,
    decision: record.decision,
    createdAt: record.createdAt,
    decidedAt: record.decidedAt,
  }));
  return Response.json({
    tools: TOOLS.map((entry) => ({
      tool: entry.tool,
      label: entry.label,
      note: entry.note,
      modes: entry.modes,
      mode: stored.get(entry.tool)?.mode ?? defaultPolicyMode(entry.tool),
      isStored: stored.has(entry.tool),
      updatedAt: stored.get(entry.tool)?.updatedAt ?? null,
    })),
    // Scoped social publishing authorizations (blueprint §1,
    // SOCIAL-DESIGN §4/§8), listed alongside the tool policies
    // so revocation has one surface. Derived views: expired
    // policies are reported as expired, never as active.
    socialPolicies: groupSocialPolicyViews(listSocialPublishPolicies(scope)),
    history,
  });
}

/**
 * Revokes a scoped social publishing authorization
 * (SOCIAL-DESIGN §8 level 2): with an operationClass, exactly
 * that scope; without one, every scope for the account. The
 * deletion is effective immediately — the next publish for
 * the scope asks again — and the connected account itself is
 * untouched. Returns how many policy rows were removed.
 */
export async function DELETE(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  let body: { platform?: unknown; accountId?: unknown; operationClass?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "A JSON body is required" }, { status: 400 });
  }
  const platform = typeof body.platform === "string" ? body.platform : "";
  const accountId = typeof body.accountId === "string" ? body.accountId : "";
  if (!(SOCIAL_PLATFORMS as readonly string[]).includes(platform) || !accountId) {
    return Response.json({ error: "A valid platform and accountId are required" }, { status: 400 });
  }
  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  const typedPlatform = platform as (typeof SOCIAL_PLATFORMS)[number];
  if (body.operationClass !== undefined && body.operationClass !== null) {
    if (body.operationClass !== "publish" && body.operationClass !== "read") {
      return Response.json({ error: "A valid operationClass is required" }, { status: 400 });
    }
    const revoked = revokeSocialPublishPolicy(scope, {
      platform: typedPlatform,
      accountId,
      operationClass: body.operationClass,
    });
    console.info(
      `[SOCIAL] policy revoked scope platform=${platform} account=${accountId} class=${body.operationClass} owner=${identity.userId} removed=${revoked ? 1 : 0}`,
    );
    return Response.json({ ok: true, revoked: revoked ? 1 : 0 });
  }
  const revoked = revokeSocialPublishPoliciesForAccount(scope, {
    platform: typedPlatform,
    accountId,
  });
  console.info(
    `[SOCIAL] policies revoked for account platform=${platform} account=${accountId} owner=${identity.userId} removed=${revoked}`,
  );
  return Response.json({ ok: true, revoked });
}

export async function PUT(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  let body: { tool?: unknown; mode?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "A JSON body is required" }, { status: 400 });
  }
  const entry = TOOLS.find((candidate) => candidate.tool === body.tool);
  if (!entry || !entry.modes) {
    return Response.json({ error: "That tool's policy cannot be changed" }, { status: 400 });
  }
  // mode: null resets to the default (revokes the stored policy).
  if (body.mode !== null && !MODES.includes(body.mode as PolicyMode)) {
    return Response.json({ error: "A valid mode is required" }, { status: 400 });
  }
  const next = body.mode as PolicyMode | null;
  if (next !== null && !entry.modes.includes(next)) {
    return Response.json({ error: "That mode is not available for this tool" }, { status: 400 });
  }
  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  setToolPolicy(scope, entry.tool, next === defaultPolicyMode(entry.tool) ? null : next);
  console.info(
    `[PERMISSIONS] policy tool=${entry.tool} set to ${next ?? "default"} owner=${identity.userId}`,
  );
  return Response.json({ ok: true });
}
