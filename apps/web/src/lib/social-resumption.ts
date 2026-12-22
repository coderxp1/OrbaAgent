import { getChatRunStore } from "@/lib/chat-runs";
import { socialPlatformLabel } from "@/lib/social-connect-card";
import {
  type SocialIntentRecord,
  claimSocialIntentDispatch,
  getSocialIntent,
  listClaimedSocialIntentDispatches,
  listConsumedUndispatchedSocialIntents,
  recordSocialIntentDispatchOutcome,
  socialIntentTaskRef,
} from "@/lib/social-intents";
import { socialProviderClient } from "@/lib/social-provider";
import {
  type SocialProviderClient,
  type SocialPublishOutcome,
  executeSocialPublish,
} from "@/lib/social-publish";
import { getSocialPublishArgs } from "@/lib/social-publish-store";

/**
 * Connection-driven resumption (blueprint §1, SOCIAL-DESIGN
 * §2.4), modeled on permission-resumption.ts (cycle 126, R4).
 *
 * A pending social intent is a blocked task's checkpoint.
 * When the OAuth return proves the connection and consumes
 * the intent, this dispatcher re-dispatches the stored task
 * reference — the original publish assignment, with the
 * account that satisfied the intent — through the normal
 * publish path (registry, scoped authorization, idempotency,
 * verification), and journals the outcome into the
 * conversation as a platform note, exactly like a permission
 * dispatch.
 *
 * Guarantees:
 * - Exactly once: the dispatch claim (one conditional UPDATE
 *   in social-intents.ts) is the single arbiter across the
 *   return route, duplicate callbacks, conversation-open
 *   sweeps, startup reconciliation and processes. A consumed
 *   intent whose dispatch state is set — dispatched, failed
 *   or unknown — is NEVER re-dispatched.
 * - A failed dispatch is journaled (dispatch state + the
 *   conversation note) and does not consume twice: the
 *   intent was consumed by the return, the dispatch is a
 *   separate, separately recorded step.
 * - A dispatch whose outcome is unknowable (the process died
 *   mid-publish, the transport threw) is recorded "unknown"
 *   and never auto-retried: the post may or may not exist,
 *   and a silent retry could publish it twice.
 *
 * Trigger points: the social return route and the connect
 * card's account selection (right after consumption), the
 * social-intents GET on conversation open, and web startup
 * (instrumentation) — the cycle-114/126 reconciliation shape.
 */

interface Identity {
  tenantId: string;
  userId: string;
}

export interface SocialResumptionDeps {
  /** Carries out one claimed intent's stored publish task.
   *  Returns "dispatched" when the publish path ran and
   *  produced a definite outcome (its text says what it was),
   *  "failed" when the dispatch could not be carried out at
   *  all. Throwing means the outcome is unknowable. */
  execute: (
    record: SocialIntentRecord,
  ) => Promise<{ status: "dispatched" | "failed"; text: string }>;
  /** Posts a platform note into the record's conversation. */
  postNote: (record: SocialIntentRecord, text: string) => void;
}

const UNKNOWN_TEXT =
  "The resumed publish may not have completed — its outcome is unknown, so it will not be retried automatically. Check the account before posting again.";

/**
 * The default note channel: a journaled, completed run record
 * whose text is the note (the permission dispatcher's shape).
 * The client folds completed journal entries back into the
 * conversation as assistant messages, so the note appears
 * without a live run. Best-effort: the intent's stored
 * dispatch state still tells the truth when the conversation
 * is next opened.
 */
function defaultPostNote(record: SocialIntentRecord, text: string): void {
  try {
    const store = getChatRunStore();
    if (!store) return;
    const runId = `soc_dispatch_${record.id}`;
    store.start({
      runId,
      traceId: runId,
      conversationId: record.conversationId,
      tenantId: record.tenantId,
      userId: record.userId,
    });
    store.appendText(runId, text);
    store.recordResult(runId, { agentLabel: "Orba" });
    store.finish(runId, "completed");
  } catch {
    // The note is reporting, not execution; the dispatch
    // record itself is already durable in the intent store.
  }
}

function publishNoteText(
  record: SocialIntentRecord,
  outcome: SocialPublishOutcome,
): { status: "dispatched" | "failed"; text: string } {
  const label = socialPlatformLabel(record.platform);
  // The quota pre-check warning (§6.5), when one was
  // journaled on the publication, is stated with the
  // outcome — never silently dropped.
  const quotaNote =
    (outcome.status === "verified" || outcome.status === "published_unverified") &&
    outcome.record.quotaWarning
      ? ` Note: ${outcome.record.quotaWarning}`
      : "";
  switch (outcome.status) {
    case "verified":
      return {
        status: "dispatched",
        text: `Your ${label} post was published and verified: ${outcome.url}${quotaNote}`,
      };
    case "published_unverified":
      return {
        status: "dispatched",
        text: outcome.providerObjectId
          ? `Your ${label} post was sent, but it could not be verified yet (reference ${outcome.providerObjectId}), so it is not counted as published. Ask me to verify it again shortly.${quotaNote}`
          : `Your ${label} post was sent, but it could not be verified yet, so it is not counted as published. Ask me to verify it again shortly.${quotaNote}`,
      };
    case "already_recorded":
      return outcome.record.status === "verified" && outcome.record.verifiedUrl
        ? {
            status: "dispatched",
            text: `Your ${label} post was already published and verified: ${outcome.record.verifiedUrl}`,
          }
        : {
            status: "dispatched",
            text: `Your ${label} post was already recorded with status "${outcome.record.status}", so it was not published again.`,
          };
    case "in_progress":
      // A claim under this intent's idempotency key is still
      // in flight (a previous attempt whose outcome was never
      // recorded): whether the post exists is unknowable from
      // here, so the dispatch reports it honestly instead of
      // claiming either success or a definite failure.
      return {
        status: "dispatched",
        text: `Your ${label} post is still being processed from an earlier attempt, so it was not published again. Its final status is not known yet.`,
      };
    case "authorization_required":
      return {
        status: "dispatched",
        text: `${label} is connected, but publishing to this account still needs your authorization, so nothing was posted. You can allow it under Settings → Permissions, then ask again.`,
      };
    case "denied":
      return {
        status: "dispatched",
        text: `Publishing to this ${label} account is blocked by a saved authorization, so nothing was posted. You can change it under Settings → Permissions.`,
      };
    case "failed":
      return {
        status: "dispatched",
        text: `The provider rejected the ${label} post, so nothing was published.`,
      };
    case "admission_pending":
      return {
        status: "failed",
        text: `Your ${label} account is connected, but publishing is not admitted for ${label} yet — its provider operations are still being verified — so nothing was posted.`,
      };
    case "not_registered":
      return {
        status: "failed",
        text: `Your ${label} account is connected, but no publish operation is registered for ${label}, so nothing was posted.`,
      };
  }
}

/**
 * Builds the default deps. `providerClient` is injectable so
 * tests can run the real dispatcher end to end (real stores,
 * real publish path) against a fake provider — no live
 * Composio call is possible from a test.
 */
export function defaultSocialResumptionDeps(
  overrides: {
    providerClient?: (identity: Identity) => SocialProviderClient | null;
    postNote?: (record: SocialIntentRecord, text: string) => void;
  } = {},
): SocialResumptionDeps {
  const providerClient = overrides.providerClient ?? socialProviderClient;
  return {
    postNote: overrides.postNote ?? defaultPostNote,
    async execute(record) {
      const label = socialPlatformLabel(record.platform);
      const identity = { tenantId: record.tenantId, userId: record.userId };
      const taskRef = socialIntentTaskRef(record);
      const argsRecord = taskRef?.publishArgsRef
        ? getSocialPublishArgs(identity, taskRef.publishArgsRef)
        : null;
      if (!argsRecord)
        return {
          status: "failed",
          text: `Your ${label} account is connected, but the stored details of the blocked publish are no longer available, so the task could not resume. Ask again to publish.`,
        };
      const accountId = record.consumedAccountId;
      if (!accountId)
        return {
          status: "failed",
          text: `Your ${label} account is connected, but no account was recorded for the blocked task, so it could not resume. Ask again to publish.`,
        };
      const client = providerClient(identity);
      if (!client)
        return {
          status: "failed",
          text: `Your ${label} account is connected, but the connector service is not configured, so the blocked publish could not resume.`,
        };
      const outcome = await executeSocialPublish({
        client,
        identity,
        platform: record.platform,
        accountId,
        args: argsRecord.args,
        // The intent id is this authorized attempt's identity
        // (§6.2): the resumed dispatch, a duplicate sweep and
        // a job retry of the same intent collapse to one
        // idempotency key and one execution.
        clientIntentId: record.id,
        operationClass: record.operationClass,
      });
      return publishNoteText(record, outcome);
    },
  };
}

export function defaultSocialResumption(): SocialResumptionDeps {
  return defaultSocialResumptionDeps();
}

/**
 * Claims and dispatches one consumed intent, if it is still
 * undispatched. Returns the terminal dispatch status, or null
 * when there was nothing to do (not consumed, or another path
 * claimed it first — duplicate callbacks and racing sweeps
 * all land here and stop).
 */
export async function dispatchSocialIntent(
  identity: Identity,
  intentId: string,
  deps: SocialResumptionDeps = defaultSocialResumption(),
): Promise<"dispatched" | "failed" | "unknown" | null> {
  const record = getSocialIntent(identity, intentId);
  if (!record || record.status !== "consumed" || record.dispatchStatus !== null) return null;
  const claimed = claimSocialIntentDispatch(intentId);
  if (!claimed) return null; // Another path claimed it first.
  console.info(
    `[SOCIAL] dispatching consumed intent=${claimed.id} platform=${claimed.platform} conversation=${claimed.conversationId}`,
  );
  let outcome: { status: "dispatched" | "failed"; text: string };
  try {
    outcome = await deps.execute(claimed);
  } catch (error) {
    // The publish may or may not have happened (transport or
    // process failure mid-dispatch): record it honestly and
    // never retry — the §2.4 at-most-once rule.
    recordSocialIntentDispatchOutcome(claimed.id, "unknown", UNKNOWN_TEXT);
    deps.postNote(claimed, UNKNOWN_TEXT);
    console.warn(
      `[SOCIAL] dispatch outcome unknown intent=${claimed.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "unknown";
  }
  recordSocialIntentDispatchOutcome(claimed.id, outcome.status, outcome.text);
  deps.postNote(claimed, outcome.text);
  console.info(`[SOCIAL] dispatch intent=${claimed.id} outcome=${outcome.status}`);
  return outcome.status;
}

/**
 * Dispatches every consumed-but-undispatched intent for an
 * identity, optionally scoped to one conversation. Returns
 * how many intents were dispatched. Safe to call repeatedly
 * and concurrently: the claim decides who executes.
 */
export async function sweepSocialIntents(
  identity: Identity,
  filter: { conversationId?: string } = {},
  deps: SocialResumptionDeps = defaultSocialResumption(),
): Promise<number> {
  const candidates = listConsumedUndispatchedSocialIntents({
    identity,
    conversationId: filter.conversationId,
  });
  let dispatched = 0;
  for (const candidate of candidates) {
    const outcome = await dispatchSocialIntent(identity, candidate.id, deps);
    if (outcome) dispatched += 1;
  }
  return dispatched;
}

/**
 * Startup reconciliation: intents a previous process claimed
 * but never reported become "unknown" (never re-dispatched),
 * each with its note; then any intents consumed while the web
 * tier was down are dispatched.
 */
export async function sweepSocialIntentsOnStartup(
  deps: SocialResumptionDeps = defaultSocialResumption(),
): Promise<void> {
  for (const record of listClaimedSocialIntentDispatches()) {
    recordSocialIntentDispatchOutcome(record.id, "unknown", UNKNOWN_TEXT);
    deps.postNote(record, UNKNOWN_TEXT);
    console.warn(`[SOCIAL] reconciled orphaned dispatch intent=${record.id} as unknown`);
  }
  const identities = new Map<string, Identity>();
  for (const record of listConsumedUndispatchedSocialIntents()) {
    const key = `${record.tenantId}\n${record.userId}`;
    if (!identities.has(key))
      identities.set(key, { tenantId: record.tenantId, userId: record.userId });
  }
  for (const identity of identities.values()) {
    await sweepSocialIntents(identity, {}, deps);
  }
}
