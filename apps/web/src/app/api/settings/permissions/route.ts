import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { defaultPolicyMode } from "@/lib/permissions";
import {
  listPermissionRequests,
  listToolPolicies,
  setToolPolicy,
  type PolicyMode,
} from "@/lib/permissions-store";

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
    history,
  });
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
  console.info(`[PERMISSIONS] policy tool=${entry.tool} set to ${next ?? "default"} owner=${identity.userId}`);
  return Response.json({ ok: true });
}
