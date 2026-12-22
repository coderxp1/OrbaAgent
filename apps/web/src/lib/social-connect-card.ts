import {
  socialIntentTaskRef,
  type SocialIntentRecord,
} from "@/lib/social-intents";
import type { SocialAccountSummary } from "@/lib/social-return";

/**
 * The connect card's data model (blueprint §1, SOCIAL-DESIGN
 * §2.3).
 *
 * The chat data-part `social-connect-required` carries ONLY
 * the pending-intent id — no platform copy, no account data, no
 * credential fields (§0.3). Everything the card shows is
 * derived server-side from the live intent record (plus the
 * caller's connected accounts and scoped publish policy), so a
 * card rendered after reload, disconnect, or in another
 * conversation shows the CURRENT state, truthfully — the cycle
 * 126 R3/R6 copy rules applied to social.
 */

export interface SocialConnectDataPart {
  type: "data-social-connect-required";
  data: { intentId: string };
}

/** Builds the data-part that raises a connect card in a
 *  conversation. It carries the intent id and nothing else. */
export function socialConnectDataPart(intentId: string): SocialConnectDataPart {
  return { type: "data-social-connect-required", data: { intentId } };
}

export type SocialConnectCardState =
  | "awaiting_connection"
  | "account_selection"
  | "authorized"
  | "consumed"
  | "expired"
  | "cancelled";

export interface SocialConnectCardView {
  intentId: string;
  platform: string;
  operationClass: string;
  /** The blocked task's own summary, from its stored task
   *  reference — what the user is being asked to unblock. */
  summary: string | null;
  state: SocialConnectCardState;
  /** Plain-language, truthful copy for the state. Never claims
   *  a connection or a publication that has not been proven. */
  message: string;
  /** Connected accounts the user may select between; present
   *  only in the account_selection state. */
  accounts?: SocialAccountSummary[];
  /** The account the intent was consumed by / bound to. */
  accountId?: string | null;
  expiresAt: number;
}

const PLATFORM_LABELS: Record<string, string> = {
  instagram: "Instagram",
  facebook: "Facebook",
  tiktok: "TikTok",
  youtube: "YouTube",
  linkedin: "LinkedIn",
  x: "X",
  pinterest: "Pinterest",
  threads: "Threads",
  reddit: "Reddit",
};

export function socialPlatformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

/**
 * Derives the card view from live state:
 * - intent status decides the terminal states (consumed,
 *   expired, cancelled);
 * - a pending intent with connected accounts waiting is the
 *   account-selection state (the connection exists; the task
 *   still needs the user's choice before anything is bound);
 * - a pending intent with none is awaiting connection;
 * - "authorized" refines "consumed": the intent was consumed
 *   AND a live scoped publish policy allows publishing for the
 *   consumed account, so the resumed task may proceed without
 *   another prompt.
 */
export function deriveSocialConnectCardView(input: {
  intent: SocialIntentRecord;
  accounts: SocialAccountSummary[];
  publishPolicyAllows: boolean;
}): SocialConnectCardView {
  const { intent, accounts, publishPolicyAllows } = input;
  const label = socialPlatformLabel(intent.platform);
  const base = {
    intentId: intent.id,
    platform: intent.platform,
    operationClass: intent.operationClass,
    summary: socialIntentTaskRef(intent)?.summary ?? null,
    expiresAt: intent.expiresAt,
  };
  switch (intent.status) {
    case "cancelled":
      return {
        ...base,
        state: "cancelled",
        message: `This connection request was dismissed. The task it blocked will not resume.`,
        accountId: intent.accountId,
      };
    case "expired":
      return {
        ...base,
        state: "expired",
        message: `This connection request expired before ${label} was connected. Ask again to restart the task.`,
        accountId: intent.accountId,
      };
    case "consumed":
      return publishPolicyAllows
        ? {
            ...base,
            state: "authorized",
            message: `${label} is connected and publishing to the selected account is authorized. The blocked task can continue.`,
            accountId: intent.consumedAccountId,
          }
        : {
            ...base,
            state: "consumed",
            message: `${label} is connected. The blocked task will continue; publishing may ask for your approval first.`,
            accountId: intent.consumedAccountId,
          };
    default: {
      // pending
      if (intent.accountId) {
        const bound = accounts.find((account) => account.id === intent.accountId);
        return bound
          ? {
              ...base,
              state: "account_selection",
              message: `Choose the ${label} account for this task to continue.`,
              accounts,
              accountId: intent.accountId,
            }
          : {
              ...base,
              state: "awaiting_connection",
              message: `Connect ${label} to continue. The account this task was waiting for is not connected yet.`,
              accountId: intent.accountId,
            };
      }
      if (accounts.length > 1)
        return {
          ...base,
          state: "account_selection",
          message: `Choose which ${label} account this task should use. Nothing is published until you choose.`,
          accounts,
        };
      if (accounts.length === 1)
        return {
          ...base,
          state: "account_selection",
          message: `A ${label} account is connected. Confirm it to continue the task.`,
          accounts,
        };
      return {
        ...base,
        state: "awaiting_connection",
        message: `Connect ${label} to continue this task. You will sign in with ${label} — Orba never asks for your password here.`,
      };
    }
  }
}
