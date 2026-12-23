import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CallerIdentity } from "@orbaagent/shared";
import type { ChatRunJournalState, ChatRunUsageSummary } from "./chat-runs";

/**
 * Settings → Workspace (General / People / Analytics) data.
 *
 * These surfaces previously rendered hardcoded values. Everything
 * served here is real: the workspace identity comes from the
 * caller's authenticated identity, the workspace name from the
 * account's stored profile, and the usage numbers are counted from
 * the platform's own journals (chat runs, conversations,
 * delegations) for exactly this tenant + user. A metric the
 * deployment does not record is null, and the UI says so — it never
 * fills the gap with an invented number.
 */

export interface WorkspaceUsage {
  conversations: { total: number; archived: number } | null;
  runs: ChatRunUsageSummary | null;
  delegations: { total: number; completed: number } | null;
  /** Run-journal health (security register GUARD-JOURNAL-DEGRADE):
   *  the operator-visible state of the run-concurrency guard's
   *  admission ledger. "ready": admission is enforced.
   *  "unconfigured": the deployment runs without a journal, so
   *  turns execute unguarded by design. "unavailable": a
   *  configured journal is broken and new turns fail closed. */
  runJournal: ChatRunJournalState;
}

export interface WorkspaceOverview {
  workspace: {
    name: string;
    tenantId: string;
    /** True when the workspace is the account's own (tenantId === userId). */
    personal: boolean;
    plan: string | null;
    planSource: string | null;
    features: string[];
  };
  account: {
    displayName: string;
    email: string;
    role: string | null;
    source: string;
  };
  /** The workspace's real member list. Workspaces are
   *  single-account today, so this is exactly the account holder. */
  members: Array<{ displayName: string; email: string; role: string; self: true }>;
  usage: WorkspaceUsage;
}

/** The two profile fields the workspace surfaces show. */
export interface StoredProfileBits {
  workspaceName?: string;
  createdAt?: string;
}

/**
 * Read the account's stored profile for its workspace name. Uses
 * the same storage rule as /api/user/profile (per-tenant file for
 * account identities, the legacy single file otherwise). Read-only
 * and best-effort: any failure yields no bits and the caller falls
 * back to identity-derived values.
 */
export async function readStoredProfileBits(
  identity: CallerIdentity,
  env: Record<string, string | undefined> = process.env,
): Promise<StoredProfileBits> {
  const base = env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");
  const file =
    identity.source === "supabase"
      ? path.join(base, identity.tenantId, "user_profile.json")
      : path.join(base, "user_profile.json");
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf-8")) as Record<string, unknown>;
    return {
      ...(typeof parsed.workspaceName === "string" && parsed.workspaceName.trim()
        ? { workspaceName: parsed.workspaceName.trim() }
        : {}),
      ...(typeof parsed.createdAt === "string" ? { createdAt: parsed.createdAt } : {}),
    };
  } catch {
    return {};
  }
}

/** Shape the overview payload from already-gathered real inputs. Pure. */
export function shapeWorkspaceOverview(input: {
  identity: CallerIdentity;
  profile: StoredProfileBits;
  usage: WorkspaceUsage;
}): WorkspaceOverview {
  const { identity, profile, usage } = input;
  const personal = identity.tenantId === identity.userId;
  const email = identity.email ?? "";
  const displayName = identity.displayName?.trim() || email || "Account";
  // The holder of a personal workspace is its owner by construction
  // (the tenant IS the account). In a shared tenant the recorded
  // account role applies.
  const memberRole = personal ? "owner" : (identity.role ?? "member");
  return {
    workspace: {
      name: profile.workspaceName || displayName || "Workspace",
      tenantId: identity.tenantId,
      personal,
      plan: identity.entitlements?.plan ?? null,
      planSource: identity.entitlements?.source ?? null,
      features: identity.entitlements ? [...identity.entitlements.features] : [],
    },
    account: {
      displayName,
      email,
      role: identity.role ?? null,
      source: identity.source,
    },
    members: [{ displayName, email, role: memberRole, self: true }],
    usage,
  };
}

export { completionRatePercent, formatDurationMs } from "./workspace-format";
