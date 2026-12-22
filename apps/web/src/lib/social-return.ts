import {
  consumeSocialIntent,
  getSocialIntent,
  type SocialIntentRecord,
} from "@/lib/social-intents";

/**
 * The social OAuth return handler (blueprint §1, SOCIAL-DESIGN
 * §2.4). Separate from the marketplace callback: the marketplace
 * flow lands on a directory page; this return exists to resume
 * a blocked task, so it must PROVE the connection before it
 * consumes the intent.
 *
 * Proof rule: the connection is real only if re-listing the
 * platform's accounts server-side (after the OAuth round trip)
 * returns an ACTIVE account for the intent's platform. A return
 * with no matching account leaves the intent pending and
 * reports "connection not completed" — never a false success,
 * never a consumed intent.
 *
 * Consumption is exactly-once via the slice-1 store's
 * conditional UPDATE: duplicate returns (refresh, double
 * redirect, racing sweeps) observe the already-consumed state
 * and report it; they cannot consume twice.
 *
 * The account listing is injected (SocialAccountLister) — the
 * production adapter re-lists through the connector chassis;
 * tests inject fakes. No live provider call happens in here.
 */

export interface SocialAccountSummary {
  /** The connected account id (the chassis' connection id). */
  id: string;
  /** Provider-side display label, when the account metadata
   *  provides one. Display data only. */
  label?: string | null;
  /** True when the account was connected under an auth
   *  config other than the one currently configured for its
   *  platform — or when no auth config is configured at all
   *  (pack §6.6). The connect flow (canConnectSocial) admits
   *  connections only under the configured auth config, so
   *  such an account's connection does not match the current
   *  configuration: it is SURFACED as an inconsistency in
   *  every accounts response, never silently trusted — the
   *  publish tool refuses to publish to it, and the
   *  publish-time authorization and admission checks remain
   *  authoritative for everything else. Absent/false means
   *  the account's auth config matches the configuration. */
  authConfigInconsistent?: boolean;
}

export interface SocialAccountLister {
  listAccounts(input: {
    identity: { tenantId: string; userId: string };
    platform: string;
  }): Promise<SocialAccountSummary[]>;
}

export type SocialReturnOutcome =
  | { status: "consumed"; intent: SocialIntentRecord; accountId: string }
  | { status: "already_consumed"; intent: SocialIntentRecord }
  | { status: "not_completed"; intent: SocialIntentRecord }
  | {
      status: "account_selection_required";
      intent: SocialIntentRecord;
      accounts: SocialAccountSummary[];
    }
  | { status: "expired"; intent: SocialIntentRecord }
  | { status: "cancelled"; intent: SocialIntentRecord }
  | { status: "not_found" };

/**
 * Handles one OAuth return for an intent.
 *
 * `selectedAccountId` is the account the user picked on the
 * connect card when several were connected (it is also read
 * from the intent's bound accountId). A selected/bound account
 * that is NOT in the re-listed accounts does not satisfy the
 * intent — a disconnected account fails closed (§5), never a
 * silent fallback to a different account.
 */
export async function handleSocialReturn(input: {
  lister: SocialAccountLister;
  identity: { tenantId: string; userId: string };
  intentId: string;
  selectedAccountId?: string | null;
}): Promise<SocialReturnOutcome> {
  const intent = getSocialIntent(input.identity, input.intentId);
  if (!intent) return { status: "not_found" };
  if (intent.status === "consumed") return { status: "already_consumed", intent };
  if (intent.status === "expired") return { status: "expired", intent };
  if (intent.status === "cancelled") return { status: "cancelled", intent };

  // The connection must be proven by re-listing, server-side.
  const accounts = await input.lister.listAccounts({
    identity: input.identity,
    platform: intent.platform,
  });
  if (accounts.length === 0) return { status: "not_completed", intent };

  const wanted = input.selectedAccountId ?? intent.accountId ?? null;
  if (wanted) {
    if (!accounts.some((account) => account.id === wanted))
      return { status: "not_completed", intent };
    const consumed = consumeSocialIntent(input.identity, intent.id, wanted);
    if (!consumed) {
      const current = getSocialIntent(input.identity, input.intentId);
      return current
        ? { status: "already_consumed", intent: current }
        : { status: "not_found" };
    }
    return { status: "consumed", intent: consumed, accountId: wanted };
  }

  if (accounts.length > 1)
    return { status: "account_selection_required", intent, accounts };

  const only = accounts[0];
  const consumed = consumeSocialIntent(input.identity, intent.id, only.id);
  if (!consumed) {
    const current = getSocialIntent(input.identity, input.intentId);
    return current ? { status: "already_consumed", intent: current } : { status: "not_found" };
  }
  return { status: "consumed", intent: consumed, accountId: only.id };
}
