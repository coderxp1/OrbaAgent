#!/usr/bin/env node
/**
 * Provision (or update) an OrbaAgent account in Supabase.
 *
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   node scripts/supabase/provision-account.mjs \
 *     --email jp@paulhartmann.dev --role administrator --plan pro [--invite] [--redirect https://orbaagent.dev/auth/confirm]
 *
 * Behaviour:
 *   - Never prints secrets. Reads the service-role key from the environment only.
 *   - If the user does not exist it is created WITHOUT a confirmed e-mail and an
 *     invitation e-mail is sent (--invite, default). The address becomes verified
 *     when the invite link is opened; until then the account cannot sign in.
 *   - Sets profiles.role and entitlements.plan (source=manual), audited.
 *   - Reads everything back and prints a verification block; exits 1 on mismatch.
 */
import { createClient } from "@supabase/supabase-js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith("--"))
      acc.push([
        a.slice(2),
        arr[i + 1]?.startsWith("--") || arr[i + 1] === undefined ? "true" : arr[i + 1],
      ]);
    return acc;
  }, []),
);
const email = String(args.email || "")
  .trim()
  .toLowerCase();
const role = String(args.role || "user");
const plan = String(args.plan || "free");
const invite = args.invite !== "false";
const redirectTo = String(
  args.redirect || `${process.env.NEXT_PUBLIC_APP_URL || "https://orbaagent.dev"}/auth/confirm`,
);
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("--email is required");
if (!["user", "administrator"].includes(role)) fail("--role must be user|administrator");
if (!["free", "pro", "enterprise"].includes(plan)) fail("--plan must be free|pro|enterprise");
if (!url || !serviceKey)
  fail("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment");

const admin = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function findUserByEmail(target) {
  let page = 1;
  for (;;) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const hit = data.users.find((u) => (u.email || "").toLowerCase() === target);
    if (hit) return hit;
    if (data.users.length < 200) return null;
    page += 1;
  }
}

let user = await findUserByEmail(email);
let created = false;
if (!user) {
  if (invite) {
    const { data, error } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo });
    if (error) fail(`invite failed: ${error.message}`);
    user = data.user;
  } else {
    const { data, error } = await admin.auth.admin.createUser({ email, email_confirm: false });
    if (error) fail(`create failed: ${error.message}`);
    user = data.user;
  }
  created = true;
}

// 1) Server-controlled mirror in app_metadata (only the service role can write it;
//    the application falls back to it while the schema tables are absent).
{
  const { error } = await admin.auth.admin.updateUserById(user.id, {
    app_metadata: { ...(user.app_metadata || {}), orba_role: role, orba_plan: plan },
  });
  if (error) fail(`app_metadata update failed: ${error.message}`);
}

// 2) Schema rows (source of truth once supabase/migrations are applied).
let schemaApplied = true;
let profile = null;
let ent = null;
{
  const { error } = await admin
    .from("profiles")
    .upsert({ id: user.id, email, role }, { onConflict: "id" });
  if (error && /relation|schema cache|does not exist/i.test(error.message)) {
    schemaApplied = false;
    console.error(
      "NOTE: schema tables missing (migrations not applied) - role/plan written to app_metadata only.",
    );
  } else if (error) fail(`profile upsert failed: ${error.message}`);
}
if (schemaApplied) {
  const { error } = await admin.rpc("admin_set_entitlement", {
    p_user: user.id,
    p_plan: plan,
    p_expires_at: null,
    p_note: `provisioned by scripts/supabase/provision-account.mjs`,
  });
  if (error) fail(`entitlement set failed: ${error.message}`);
  const [{ data: p, error: pErr }, { data: e, error: eErr }] = await Promise.all([
    admin.from("profiles").select("id, email, role").eq("id", user.id).single(),
    admin
      .from("entitlements")
      .select("plan, source, status, expires_at")
      .eq("user_id", user.id)
      .single(),
  ]);
  if (pErr || eErr) fail(`read-back failed: ${pErr?.message || eErr?.message}`);
  profile = p;
  ent = e;
}

// Read back.
const fresh = (await admin.auth.admin.getUserById(user.id)).data.user;

const report = {
  userId: user.id,
  email: fresh?.email,
  created,
  emailConfirmedAt: fresh?.email_confirmed_at ?? null,
  identities: (fresh?.identities ?? []).map((i) => i.provider),
  schemaApplied,
  appMetadataRole: fresh?.app_metadata?.orba_role ?? null,
  appMetadataPlan: fresh?.app_metadata?.orba_plan ?? null,
  role: profile?.role ?? fresh?.app_metadata?.orba_role ?? null,
  plan: ent?.plan ?? fresh?.app_metadata?.orba_plan ?? null,
  entitlementSource: ent?.source ?? (schemaApplied ? null : "app_metadata"),
  entitlementStatus: ent?.status ?? (schemaApplied ? null : "active"),
  invitationSent: created && invite,
};
console.log(JSON.stringify(report, null, 2));
if (
  report.role !== role ||
  report.plan !== plan ||
  report.appMetadataRole !== role ||
  report.appMetadataPlan !== plan
)
  fail("verification mismatch");
if (!report.emailConfirmedAt)
  console.error(
    "NOTE: e-mail not yet verified - the account cannot sign in until the invitation/verification link is opened.",
  );

function fail(msg) {
  console.error(`provision-account: ${msg}`);
  process.exit(1);
}
