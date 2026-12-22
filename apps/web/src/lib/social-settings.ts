import { socialPlatformLabel } from "@/lib/social-connect-card";
import type { SocialPublishPolicy } from "@/lib/social-publish-store";

/**
 * Settings derivation for scoped publishing authorizations
 * (blueprint §1, SOCIAL-DESIGN §4 + §8 level 2).
 *
 * The Settings → Permissions surface lists social publish
 * policies alongside tool policies so revocation does not
 * gain a hidden fourth surface. This module is the pure
 * derivation behind it — stored policy in, display view out —
 * kept separate from the component so the states are unit
 * testable and the UI stays a thin renderer.
 *
 * Truthfulness rules: an expired policy is shown as expired
 * (it no longer authorizes anything — the authorization check
 * treats it as "ask"), never as active; a deny is shown as
 * blocked, not softened; the default-account marker is shown
 * where it is stored. Revocation deletes the row outright
 * (§8), so there is no "revoked" display state to render:
 * after revocation the policy is simply gone from the list.
 */

export type SocialPolicyDisplayState = "active" | "expired";

export interface SocialPolicyView {
  platform: string;
  platformLabel: string;
  accountId: string;
  operationClass: string;
  mode: string;
  modeLabel: string;
  state: SocialPolicyDisplayState;
  /** Plain-language statement of what this policy does NOW. */
  effect: string;
  isDefaultAccount: boolean;
  expiresAt: number | null;
  updatedAt: number;
}

export interface SocialPolicyAccountGroup {
  platform: string;
  platformLabel: string;
  accountId: string;
  scopes: SocialPolicyView[];
}

const MODE_LABELS: Record<string, string> = {
  allow: "Always allow",
  ask: "Always ask",
  deny: "Blocked",
};

export function deriveSocialPolicyView(
  policy: SocialPublishPolicy,
  now: number = Date.now(),
): SocialPolicyView {
  const platformLabel = socialPlatformLabel(policy.platform);
  const expired = policy.expiresAt !== null && policy.expiresAt <= now;
  const modeLabel = MODE_LABELS[policy.mode] ?? policy.mode;
  const effect = expired
    ? `Expired — publishing to this ${platformLabel} account asks again.`
    : policy.mode === "allow"
      ? `Orba may publish to this ${platformLabel} account without asking.`
      : policy.mode === "deny"
        ? `Publishing to this ${platformLabel} account is blocked.`
        : `Orba asks before publishing to this ${platformLabel} account.`;
  return {
    platform: policy.platform,
    platformLabel,
    accountId: policy.accountId,
    operationClass: policy.operationClass,
    mode: policy.mode,
    modeLabel,
    state: expired ? "expired" : "active",
    effect,
    isDefaultAccount: policy.isDefaultAccount,
    expiresAt: policy.expiresAt,
    updatedAt: policy.updatedAt,
  };
}

/** Groups policy views by (platform, account) so the
 *  Settings surface can offer per-account revocation (§8:
 *  "revoke everything for this account") next to per-scope
 *  revocation. Ordering is stable: platform, then account,
 *  then operation class. */
export function groupSocialPolicyViews(
  policies: SocialPublishPolicy[],
  now: number = Date.now(),
): SocialPolicyAccountGroup[] {
  const views = policies
    .map((policy) => deriveSocialPolicyView(policy, now))
    .sort((a, b) =>
      a.platform !== b.platform
        ? a.platform < b.platform
          ? -1
          : 1
        : a.accountId !== b.accountId
          ? a.accountId < b.accountId
            ? -1
            : 1
          : a.operationClass < b.operationClass
            ? -1
            : 1,
    );
  const groups: SocialPolicyAccountGroup[] = [];
  for (const view of views) {
    const last = groups[groups.length - 1];
    if (last && last.platform === view.platform && last.accountId === view.accountId) {
      last.scopes.push(view);
    } else {
      groups.push({
        platform: view.platform,
        platformLabel: view.platformLabel,
        accountId: view.accountId,
        scopes: [view],
      });
    }
  }
  return groups;
}
