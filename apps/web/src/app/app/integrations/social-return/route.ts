import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { socialAccountLister } from "@/lib/social-accounts";
import { getSocialIntent } from "@/lib/social-intents";
import { dispatchSocialIntent } from "@/lib/social-resumption";
import { handleSocialReturn, type SocialReturnOutcome } from "@/lib/social-return";

/**
 * The social OAuth return (SOCIAL-DESIGN §2.4) — a route of
 * its own, NOT the marketplace callback: the marketplace flow
 * lands on a directory page, while this return must prove the
 * connection and resume the blocked task's checkpoint.
 *
 * Proof before consumption: the handler re-lists the
 * platform's accounts server-side; the intent is consumed
 * exactly once only when an ACTIVE account for the platform
 * now exists. A return without a real connection leaves the
 * intent pending and reports "not_completed" — the user lands
 * back in the app with the truthful outcome in the URL, and
 * the connect card (which live-fetches its state) shows it.
 */

function backToApp(request: Request, status: string, intentId: string) {
  const target = new URL("/app", request.url);
  target.searchParams.set("social_return", status);
  target.searchParams.set("intent", intentId);
  return Response.redirect(target.href, 303);
}

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  const intentId = new URL(request.url).searchParams.get("intent") ?? "";
  if (unauthenticated) {
    const login = new URL("/login", request.url);
    return Response.redirect(login.href, 303);
  }
  const scoped = { tenantId: identity.tenantId, userId: identity.userId };
  if (!intentId || !getSocialIntent(scoped, intentId)) {
    return backToApp(request, "not_found", intentId);
  }
  const lister = socialAccountLister();
  if (!lister) return backToApp(request, "not_completed", intentId);
  let outcome: SocialReturnOutcome;
  try {
    outcome = await handleSocialReturn({ lister, identity: scoped, intentId });
  } catch {
    // A failed re-list proves nothing either way: the intent
    // stays pending and the card keeps asking — never a
    // fabricated success.
    return backToApp(request, "not_completed", intentId);
  }
  if (outcome.status === "consumed") {
    // Resume the blocked task (§2.4): the resumption
    // dispatcher re-dispatches the stored task reference
    // through the publish path and journals the outcome into
    // the conversation. Exactly-once by the dispatch claim —
    // a duplicate return lands on already_consumed above and
    // never reaches here, and the conversation-open sweep is
    // the reconciliation path if this dispatch is interrupted.
    await dispatchSocialIntent(scoped, intentId).catch(() => {});
  }
  return backToApp(request, outcome.status, intentId);
}
