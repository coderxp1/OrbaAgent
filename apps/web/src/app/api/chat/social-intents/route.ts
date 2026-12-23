import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { managedApps } from "@/lib/managed-apps";
import { socialAccountLister } from "@/lib/social-accounts";
import { type SocialConnectCardView, deriveSocialConnectCardView } from "@/lib/social-connect-card";
import {
  type SocialIntentRecord,
  bindSocialIntentAccount,
  cancelSocialIntent,
  getSocialIntent,
  listSocialIntents,
} from "@/lib/social-intents";
import { checkSocialPublishAuthorization } from "@/lib/social-publish-store";
import { dispatchSocialIntent, sweepSocialIntents } from "@/lib/social-resumption";
import { handleSocialReturn } from "@/lib/social-return";

/**
 * The social connect card's live state (SOCIAL-DESIGN §2.3).
 *
 * The chat data-part carries only the intent id; this route is
 * where the card's state actually comes from, so a card
 * rendered after reload, disconnect, or in another conversation
 * shows live state. Everything is scoped to the caller's own
 * identity — an intent id alone grants nothing.
 */

async function cardView(
  identity: { tenantId: string; userId: string },
  intent: SocialIntentRecord,
): Promise<SocialConnectCardView> {
  let accounts: Awaited<
    ReturnType<NonNullable<ReturnType<typeof socialAccountLister>>["listAccounts"]>
  > = [];
  if (intent.status === "pending") {
    const lister = socialAccountLister();
    if (lister) {
      try {
        accounts = await lister.listAccounts({ identity, platform: intent.platform });
      } catch {
        accounts = [];
      }
    }
  }
  const publishPolicyAllows =
    intent.status === "consumed" && intent.consumedAccountId
      ? checkSocialPublishAuthorization(identity, {
          platform: intent.platform,
          accountId: intent.consumedAccountId,
          operationClass: intent.operationClass,
        }) === "allow"
      : false;
  return deriveSocialConnectCardView({ intent, accounts, publishPolicyAllows });
}

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const scoped = { tenantId: identity.tenantId, userId: identity.userId };
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (id) {
    const intent = getSocialIntent(scoped, id);
    if (!intent) return Response.json({ error: "Intent not found" }, { status: 404 });
    if (intent.status === "consumed" && intent.dispatchStatus === null) {
      // Conversation-open reconciliation (§2.4, the
      // permissions GET shape): a consumed intent whose
      // dispatch was interrupted is resumed here. The claim
      // keeps it exactly-once; after the first dispatch this
      // is a cheap no-op for the card's polling.
      await sweepSocialIntents(scoped, { conversationId: intent.conversationId }).catch(() => {});
      const current = getSocialIntent(scoped, id) ?? intent;
      return Response.json({ card: await cardView(scoped, current) });
    }
    return Response.json({ card: await cardView(scoped, intent) });
  }
  const conversationId = url.searchParams.get("c") ?? "";
  if (!/^session_[0-9]{13}$/.test(conversationId)) {
    return Response.json(
      { error: "An intent id or a valid conversation id is required" },
      { status: 400 },
    );
  }
  await sweepSocialIntents(scoped, { conversationId }).catch(() => {});
  const intents = listSocialIntents(scoped, { conversationId, limit: 20 });
  const cards = await Promise.all(intents.map((intent) => cardView(scoped, intent)));
  return Response.json({ cards });
}

export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  let body: { intentId?: unknown; action?: unknown; accountId?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "A JSON body is required" }, { status: 400 });
  }
  const intentId = typeof body.intentId === "string" ? body.intentId : "";
  const action = typeof body.action === "string" ? body.action : "";
  if (!intentId || !["connect", "select_account", "dismiss"].includes(action)) {
    return Response.json({ error: "intentId and a valid action are required" }, { status: 400 });
  }
  const scoped = { tenantId: identity.tenantId, userId: identity.userId };
  const intent = getSocialIntent(scoped, intentId);
  if (!intent) return Response.json({ error: "Intent not found" }, { status: 404 });

  if (action === "dismiss") {
    const updated = cancelSocialIntent(scoped, intentId) ?? intent;
    return Response.json({ card: await cardView(scoped, updated) });
  }

  if (intent.status !== "pending") {
    return Response.json(
      {
        error: "This connection request is no longer active.",
        card: await cardView(scoped, intent),
      },
      { status: 409 },
    );
  }

  if (action === "select_account") {
    const accountId = typeof body.accountId === "string" ? body.accountId : "";
    if (!accountId) {
      return Response.json({ error: "accountId is required" }, { status: 400 });
    }
    const lister = socialAccountLister();
    if (!lister) {
      return Response.json(
        { error: "Connector service is not configured.", card: await cardView(scoped, intent) },
        { status: 409 },
      );
    }
    // Binding alone never consumes: the return handler re-proves
    // the connection from the server-side account list and is
    // the only path that consumes the intent.
    bindSocialIntentAccount(scoped, intentId, accountId);
    const outcome = await handleSocialReturn({
      lister,
      identity: scoped,
      intentId,
      selectedAccountId: accountId,
    });
    if (outcome.status === "consumed") {
      // Resume the blocked task with the selected account
      // (§2.4) — exactly-once by the dispatch claim.
      await dispatchSocialIntent(scoped, intentId).catch(() => {});
    }
    const current = getSocialIntent(scoped, intentId) ?? intent;
    return Response.json({
      outcome: outcome.status,
      card: await cardView(scoped, current),
    });
  }

  // action === "connect": start (or restart) the OAuth flow.
  // The OAuth URL comes from the connector chassis; the social
  // return path carries the intent id so the return can resume
  // the blocked task. No credential fields exist in this flow.
  const service = managedApps();
  if (!service) {
    return Response.json(
      { error: "Connector service is not configured.", card: await cardView(scoped, intent) },
      { status: 409 },
    );
  }
  try {
    const url = await service.connect(
      scoped,
      intent.platform,
      `/app/integrations/social-return?intent=${encodeURIComponent(intent.id)}`,
    );
    return Response.json({ url });
  } catch {
    return Response.json(
      {
        error: "Connection is not configured for this platform yet.",
        card: await cardView(scoped, intent),
      },
      { status: 409 },
    );
  }
}
