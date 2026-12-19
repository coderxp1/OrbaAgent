import { readJson, rejectUntrustedOrigin } from "@/lib/auth/flows";
import { authorize, authorizeAdministrator, resolveRequestIdentity } from "@/lib/auth/guard";
import { supabaseAuthEnabled } from "@/lib/supabase/env";
import { supabaseAdminClient } from "@/lib/supabase/server";
import { isPlanId, isRoleId } from "@orbaagent/shared";

/**
 * Administrator account management.
 *
 *   GET  /api/admin/accounts?q=<email fragment>   list accounts with role + plan
 *   POST /api/admin/accounts { userId | email, role?, plan?, expiresAt?, note? }
 *
 * The service-role client is only created after the caller has been verified
 * as an administrator; every change goes through the audited SQL functions.
 */
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const rejected = authorize(identity, mode, request) ?? authorizeAdministrator(identity);
  if (rejected) return rejected;
  if (!supabaseAuthEnabled()) return Response.json({ accounts: [] });
  const q = (new URL(request.url).searchParams.get("q") || "").trim().toLowerCase();
  const admin = supabaseAdminClient();
  let query = admin
    .from("profiles")
    .select(
      "id, email, display_name, role, created_at, entitlements(plan, source, status, expires_at)",
    )
    .order("created_at", { ascending: false })
    .limit(100);
  if (q) query = query.ilike("email", `%${q}%`);
  const { data, error } = await query;
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ accounts: data });
}

export async function POST(request: Request) {
  const untrusted = rejectUntrustedOrigin(request);
  if (untrusted) return untrusted;
  const { identity, mode } = await resolveRequestIdentity(request);
  const rejected = authorize(identity, mode, request) ?? authorizeAdministrator(identity);
  if (rejected) return rejected;
  if (!supabaseAuthEnabled())
    return Response.json({ error: "Supabase not configured" }, { status: 503 });
  const body = await readJson<{
    userId?: unknown;
    email?: unknown;
    role?: unknown;
    plan?: unknown;
    expiresAt?: unknown;
    note?: unknown;
  }>(request);
  if (!body) return Response.json({ error: "Invalid body" }, { status: 400 });
  const admin = supabaseAdminClient();

  let userId = typeof body.userId === "string" ? body.userId : null;
  if (!userId && typeof body.email === "string") {
    const { data } = await admin
      .from("profiles")
      .select("id")
      .ilike("email", body.email.trim())
      .maybeSingle();
    userId = (data?.id as string | undefined) ?? null;
  }
  if (!userId) return Response.json({ error: "Account not found" }, { status: 404 });

  const changes: Record<string, unknown> = {};
  if (body.role !== undefined) {
    if (!isRoleId(body.role)) return Response.json({ error: "Invalid role" }, { status: 400 });
    if (userId === identity.userId && body.role !== "administrator")
      return Response.json({ error: "You cannot demote yourself" }, { status: 400 });
    const { error } = await admin.rpc("admin_set_role", { p_user: userId, p_role: body.role });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    changes.role = body.role;
  }
  if (body.plan !== undefined) {
    if (!isPlanId(body.plan)) return Response.json({ error: "Invalid plan" }, { status: 400 });
    const expiresAt =
      typeof body.expiresAt === "string" && !Number.isNaN(Date.parse(body.expiresAt))
        ? new Date(body.expiresAt).toISOString()
        : null;
    const { error } = await admin.rpc("admin_set_entitlement", {
      p_user: userId,
      p_plan: body.plan,
      p_expires_at: expiresAt,
      p_note: typeof body.note === "string" ? body.note.slice(0, 500) : `set by ${identity.userId}`,
    });
    if (error) return Response.json({ error: error.message }, { status: 500 });
    changes.plan = body.plan;
    changes.expiresAt = expiresAt;
  }
  await admin.from("admin_audit").insert({
    actor_id: identity.userId,
    action: "admin.accounts.update",
    subject_id: userId,
    details: changes,
  });
  return Response.json({ success: true, userId, changes });
}
