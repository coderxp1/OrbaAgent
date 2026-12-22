import { createHash } from "node:crypto";
import type { SocialOperationClass, SocialPlatform } from "@/lib/social-intents";
import { type SocialPublishEntry, publishEntryFor } from "@/lib/social-publish-policy";
import {
  type SocialPublicationRecord,
  checkSocialPublishAuthorization,
  claimSocialPublication,
  getSocialPublication,
  journalSocialPublicationStage,
  recordSocialPublicationOutcome,
} from "@/lib/social-publish-store";

/**
 * The social publish execution path (blueprint §1,
 * SOCIAL-DESIGN §3.2, §6). TIER_2_PUBLISH: this is the second,
 * separately audited provider execute call site — one per tier.
 *
 * Every provider interaction goes through the injected
 * SocialProviderClient. Production wiring adapts the Composio
 * client; tests inject a fake. This module never imports the
 * live client, so no test (and no import of this module) can
 * make a live provider call.
 *
 * Truthfulness rules (§0.2, §6.1): a publication is "verified"
 * only when the verification read-back returns the created
 * object with its genuine URL. A provider acceptance whose
 * read-back fails is "published_unverified" — reported as such,
 * NEVER as success.
 */

export interface SocialProviderClient {
  /** Executes the registry publish operation against the
   *  connected account. Resolves with the provider object id of
   *  the created object; rejects when the provider refuses.
   *  When the provider refuses because the staged object was
   *  ALREADY published (Instagram: HTTP 409 on a double
   *  publish), rejects with SocialProviderAlreadyPublishedError
   *  instead — that refusal is evidence of publication, not a
   *  failure to retry. */
  executePublish(input: {
    operation: string;
    accountId: string;
    args: Record<string, unknown>;
  }): Promise<{ providerObjectId: string }>;
  /** Staged flows only: resolves the connected account's
   *  provider-side user id via the registry resolve operation
   *  (Instagram: INSTAGRAM_GET_USER_INFO). The id this returns
   *  — never the connected-account id — is what the create and
   *  publish operations receive as their user argument. */
  resolveProviderUserId?(input: {
    operation: string;
    accountId: string;
  }): Promise<{ providerUserId: string }>;
  /** Staged flows only: executes the registry create operation
   *  (Instagram: create the media container). Resolves with
   *  the staged object's id, which the publish path journals
   *  before the publish stage runs. */
  createPublishContainer?(input: {
    operation: string;
    accountId: string;
    args: Record<string, unknown>;
  }): Promise<{ containerId: string }>;
  /** Staged flows only: reads the account's publishing quota
   *  via the registry quota operation (Instagram:
   *  INSTAGRAM_GET_IG_USER_CONTENT_PUBLISHING_LIMIT) for the
   *  pre-publish quota check (pack §6.5). Resolves with the
   *  usage and the limit as plain numbers; rejects when the
   *  quota cannot be read or the response carries no usable
   *  figures — the publish path treats a rejection as "quota
   *  unknown", never as "quota available". */
  readPublishQuota?(input: {
    operation: string;
    accountId: string;
  }): Promise<{ usage: number; total: number }>;
  /** Read-back of the created object via the registry verify
   *  operation. Resolves with the object's canonical URL from
   *  the read-back response, or null when the object cannot be
   *  read back (yet). `idArgument` is the argument name the
   *  verify operation takes the object id under (from the
   *  registry entry; "id" when the entry does not name one).
   *  `urlField` is the response field the read-back carries
   *  the object's genuine link under, when the registry entry
   *  names one (Facebook: `permalink_url`); absent, the
   *  adapter's generic field list applies. */
  verifyPublication(input: {
    operation: string;
    accountId: string;
    providerObjectId: string;
    idArgument: string;
    urlField?: string;
  }): Promise<{ url: string } | null>;
}

/**
 * The provider's double-publish protection, surfaced by the
 * client adapter (Instagram: publishing the same container
 * twice returns HTTP 409). This is ALREADY-PUBLISHED evidence:
 * the publish path treats it as a successful publish stage and
 * proceeds to verification — it is never a retry trigger,
 * because re-publishing is exactly what the provider is
 * refusing. Carries the published object's id when the
 * provider's refusal identifies it; null when it does not (the
 * publication is then recorded honestly as unverified — it
 * exists, but cannot be read back without its id).
 */
export class SocialProviderAlreadyPublishedError extends Error {
  readonly providerObjectId: string | null;
  constructor(providerObjectId: string | null = null) {
    super("The provider reports this post is already published.");
    this.name = "SocialProviderAlreadyPublishedError";
    this.providerObjectId = providerObjectId;
  }
}

/** How long a staged object stays publishable at the provider
 *  (Instagram media containers expire ~24 hours after
 *  creation, SOCIAL-ADMISSION-INSTAGRAM.md §1.2). A resumption
 *  that finds its journaled container older than this records
 *  an honest failure instead of attempting a publish the
 *  provider would refuse — and instead of creating a
 *  replacement container, which would change what the user
 *  authorized. */
export const SOCIAL_CONTAINER_TTL_MS = 24 * 60 * 60 * 1000;

export type SocialPublishOutcome =
  | { status: "verified"; record: SocialPublicationRecord; url: string }
  | {
      status: "published_unverified";
      record: SocialPublicationRecord;
      providerObjectId: string | null;
    }
  | { status: "already_recorded"; record: SocialPublicationRecord }
  | { status: "in_progress"; record: SocialPublicationRecord }
  | { status: "failed"; record: SocialPublicationRecord | null; reason: string }
  | { status: "authorization_required"; reason: string }
  | { status: "denied"; reason: string }
  | { status: "not_registered"; reason: string }
  | { status: "admission_pending"; reason: string };

/** Only a verified publication may be reported as a success
 *  (SOCIAL-DESIGN §6.1: user-facing success claims require
 *  "verified"). Everything else carries its own truthful
 *  status. */
export function isPublishSuccess(outcome: SocialPublishOutcome): boolean {
  return outcome.status === "verified";
}

function canonicalArgsHash(args: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, canonical(entry)]),
      );
    }
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(args)))
    .digest("hex");
}

/**
 * The §6.2 idempotency key. `clientIntentId` is the id of the
 * card/intent/permission row that authorized this attempt, so
 * a double-click, a client retry, a resumed dispatch and a job
 * retry of the SAME authorized attempt collapse to one key,
 * while a genuinely new post (new intent) gets a new key even
 * with identical content.
 */
export function socialPublishIdempotencyKey(input: {
  tenantId: string;
  userId: string;
  platform: SocialPlatform;
  accountId: string;
  publishOperation: string;
  args: Record<string, unknown>;
  clientIntentId: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "orba-social-publish-v1",
        input.tenantId,
        input.userId,
        input.platform,
        input.accountId,
        input.publishOperation,
        canonicalArgsHash(input.args),
        input.clientIntentId,
      ]),
    )
    .digest("hex");
}

/**
 * Executes one publish attempt, in the §3.2 order:
 * registry → scoped authorization → idempotency claim →
 * provider execution → verification read-back → recorded
 * outcome. Account resolution and connection raising happen
 * before this function is called (the caller holds a concrete
 * accountId from the connect-card / account-selection flow).
 */
export async function executeSocialPublish(input: {
  client: SocialProviderClient;
  identity: { tenantId: string; userId: string };
  platform: SocialPlatform;
  accountId: string;
  args: Record<string, unknown>;
  clientIntentId: string;
  operationClass?: SocialOperationClass;
}): Promise<SocialPublishOutcome> {
  const operationClass = input.operationClass ?? "publish";

  // 1. Registry: refuse unregistered platform/operation pairs —
  //    no free-form provider writes, ever.
  const entry = publishEntryFor(input.platform);
  if (!entry)
    return {
      status: "not_registered",
      reason: `No publish operation is registered for ${input.platform}.`,
    };
  // Admission honesty (capability matrix §1): a proposed entry
  // whose operation set is still to-verify never executes.
  if (entry.admission !== "admitted")
    return {
      status: "admission_pending",
      reason: `Publishing to ${input.platform} is not admitted yet: its provider operation set is still being verified.`,
    };

  // 2. Scoped publishing authorization (§4). A scoped deny ends
  //    the attempt — denied means denied, no fallback method.
  const authorization = checkSocialPublishAuthorization(input.identity, {
    platform: input.platform,
    accountId: input.accountId,
    operationClass,
  });
  if (authorization === "deny")
    return {
      status: "denied",
      reason:
        "Publishing to this account is blocked by a saved authorization. Change it in Settings to publish.",
    };
  if (authorization === "ask")
    return {
      status: "authorization_required",
      reason: "This publish needs the account owner's authorization first.",
    };

  // 3. Idempotency: claim the key by INSERT before execution.
  //    The single claim spans the WHOLE operation — for a
  //    staged entry, the create, publish and verify stages all
  //    execute under this one claim, so no stage can run twice
  //    for one authorized attempt. Already claimed → return
  //    the recorded outcome, resume a staged attempt whose
  //    container is journaled (below), or report in-progress;
  //    never blindly re-execute.
  const idempotencyKey = socialPublishIdempotencyKey({
    tenantId: input.identity.tenantId,
    userId: input.identity.userId,
    platform: input.platform,
    accountId: input.accountId,
    publishOperation: entry.publishOperation,
    args: input.args,
    clientIntentId: input.clientIntentId,
  });
  const claim = claimSocialPublication({
    identity: input.identity,
    idempotencyKey,
    platform: input.platform,
    accountId: input.accountId,
    publishOperation: entry.publishOperation,
    createOperation: entry.createOperation ?? null,
  });
  if (!claim.claimed) {
    const record = claim.record;
    if (record.status !== "in_progress") return { status: "already_recorded", record };
    // Resumption: a staged attempt that journaled its
    // container before the interruption can safely continue
    // at the publish stage with THAT container (see
    // resumeStagedPublish). Anything else still in progress —
    // a single-step attempt, or a staged attempt with no
    // journaled container — cannot be distinguished from a
    // live attempt or a create whose response was lost, so it
    // is reported honestly and never re-executed.
    if (
      entry.createOperation &&
      record.createOperation === entry.createOperation &&
      record.publishOperation === entry.publishOperation &&
      record.containerId &&
      record.providerUserId
    ) {
      return resumeStagedPublish({
        client: input.client,
        entry,
        accountId: input.accountId,
        idempotencyKey,
        record,
      });
    }
    return { status: "in_progress", record };
  }

  // 4. Execute through the injected provider client: the
  //    staged flow for entries with a create operation, the
  //    direct publish for single-step entries.
  if (entry.createOperation) {
    // 4a. Quota pre-check (pack §6.5), staged entries only,
    //     before the create stage: an account at its
    //     publishing limit is refused HERE — truthfully, and
    //     without burning a staged object against the
    //     provider's container ceiling. A quota that cannot
    //     be read does not block the publish (the check is a
    //     pre-check, not a gate the provider enforces for
    //     us), but it never degrades silently either: the
    //     warning is journaled on the publication record and
    //     travels with its outcome.
    if (entry.quotaOperation && input.client.readPublishQuota) {
      let quota: { usage: number; total: number } | null = null;
      try {
        quota = await input.client.readPublishQuota({
          operation: entry.quotaOperation,
          accountId: input.accountId,
        });
      } catch {
        quota = null;
      }
      if (quota && quota.usage >= quota.total) {
        const record = recordSocialPublicationOutcome(idempotencyKey, { status: "failed" });
        return {
          status: "failed",
          record,
          reason: `The account has reached its publishing limit (${quota.usage} of ${quota.total} posts in the current period), so nothing was posted.`,
        };
      }
      if (!quota) {
        journalSocialPublicationStage(idempotencyKey, {
          quotaWarning: `The account's publishing quota could not be checked before this publish (${entry.quotaOperation} did not return usable figures), so it proceeded without the quota pre-check.`,
        });
      }
    }
    return runStagedPublish({
      client: input.client,
      entry,
      accountId: input.accountId,
      args: input.args,
      idempotencyKey,
    });
  }
  let providerObjectId: string;
  try {
    const executed = await input.client.executePublish({
      operation: entry.publishOperation,
      accountId: input.accountId,
      args: input.args,
    });
    providerObjectId = executed.providerObjectId;
    if (!providerObjectId) throw new Error("Provider returned no object id.");
  } catch {
    const record = recordSocialPublicationOutcome(idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record,
      reason: "The provider rejected the publish. Nothing was posted.",
    };
  }
  return verifyAndRecord({
    client: input.client,
    entry,
    accountId: input.accountId,
    providerObjectId,
    idempotencyKey,
  });
}

/**
 * The verification tail shared by every execution shape
 * (§6.1): read the created object back through the registry
 * verify operation; the genuine link comes from the read-back
 * response only. A failed read-back leaves the publication
 * honestly unverified — never a success.
 */
async function verifyAndRecord(input: {
  client: SocialProviderClient;
  entry: SocialPublishEntry;
  accountId: string;
  providerObjectId: string;
  idempotencyKey: string;
}): Promise<SocialPublishOutcome> {
  let verifiedUrl: string | null = null;
  try {
    const readBack = await input.client.verifyPublication({
      operation: input.entry.verifyOperation,
      accountId: input.accountId,
      providerObjectId: input.providerObjectId,
      idArgument: input.entry.verifyIdArgument ?? "id",
      urlField: input.entry.verifyUrlField,
    });
    verifiedUrl = readBack?.url ?? null;
  } catch {
    verifiedUrl = null;
  }
  if (verifiedUrl) {
    const record = recordSocialPublicationOutcome(input.idempotencyKey, {
      status: "verified",
      providerObjectId: input.providerObjectId,
      verifiedUrl,
    });
    return { status: "verified", record: record!, url: verifiedUrl };
  }
  const record = recordSocialPublicationOutcome(input.idempotencyKey, {
    status: "published_unverified",
    providerObjectId: input.providerObjectId,
  });
  return {
    status: "published_unverified",
    record: record!,
    providerObjectId: input.providerObjectId,
  };
}

/** The publish operation polls for the staged object to
 *  finish processing before publishing it; video containers
 *  commonly need longer than the provider's default wait
 *  (SOCIAL-ADMISSION-INSTAGRAM.md §1.2). Derived from the
 *  content arguments on a fresh run; a resumption no longer
 *  has the arguments, and waiting longer is the safe
 *  direction, so it always passes the extended wait. */
function stagedMaxWaitSeconds(args: Record<string, unknown> | null): number | undefined {
  if (!args) return 120;
  const isVideo = args.video_url != null || args.video_file != null || args.media_type === "REELS";
  return isVideo ? 120 : undefined;
}

/**
 * The publish stage of a staged flow, plus verification —
 * shared by the fresh staged run and by resumption, so both
 * publish the journaled container exactly the same way.
 *
 * The provider's double-publish protection (409) is treated
 * as already-published evidence: it arises when an earlier
 * publish of this container actually succeeded but its
 * response (or this process) was lost before the outcome was
 * recorded. The flow proceeds to verification with the media
 * id the refusal carries; when it carries none, the outcome
 * is an honest published_unverified with no object id — the
 * post exists, and claiming either success or failure would
 * be false. The 409 is never retried.
 */
async function publishStagedContainerAndVerify(input: {
  client: SocialProviderClient;
  entry: SocialPublishEntry;
  accountId: string;
  providerUserId: string;
  containerId: string;
  maxWaitSeconds?: number;
  idempotencyKey: string;
}): Promise<SocialPublishOutcome> {
  const entry = input.entry;
  if (!entry.providerUserIdArgument || !entry.containerIdArgument) {
    const record = recordSocialPublicationOutcome(input.idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record,
      reason: `The staged publish configuration for ${entry.platform} is incomplete, so nothing was posted.`,
    };
  }
  let providerObjectId: string;
  try {
    const executed = await input.client.executePublish({
      operation: entry.publishOperation,
      accountId: input.accountId,
      args: {
        [entry.providerUserIdArgument]: input.providerUserId,
        [entry.containerIdArgument]: input.containerId,
        ...(input.maxWaitSeconds !== undefined ? { max_wait_seconds: input.maxWaitSeconds } : {}),
      },
    });
    providerObjectId = executed.providerObjectId;
    if (!providerObjectId) throw new Error("Provider returned no object id.");
  } catch (error) {
    if (error instanceof SocialProviderAlreadyPublishedError) {
      if (error.providerObjectId) {
        return verifyAndRecord({
          client: input.client,
          entry,
          accountId: input.accountId,
          providerObjectId: error.providerObjectId,
          idempotencyKey: input.idempotencyKey,
        });
      }
      const record = recordSocialPublicationOutcome(input.idempotencyKey, {
        status: "published_unverified",
        providerObjectId: null,
      });
      return { status: "published_unverified", record: record!, providerObjectId: null };
    }
    const record = recordSocialPublicationOutcome(input.idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record,
      reason: "The provider rejected the publish. Nothing was posted.",
    };
  }
  return verifyAndRecord({
    client: input.client,
    entry,
    accountId: input.accountId,
    providerObjectId,
    idempotencyKey: input.idempotencyKey,
  });
}

/**
 * The staged execution (SOCIAL-ADMISSION-INSTAGRAM.md §6):
 * resolve the provider user id → create the staged object →
 * JOURNAL it → publish it → verify by read-back, all under
 * the one claim taken in executeSocialPublish.
 *
 * Failure honesty per stage: a resolution failure is a
 * pre-execution refusal (no create call is made, nothing is
 * posted); a create failure posts nothing; both are recorded
 * as failed so the same authorized attempt can never silently
 * re-run. The container is journaled BEFORE the publish stage
 * runs, so a crash in between is resumable (resumeStagedPublish)
 * with the same container.
 */
async function runStagedPublish(input: {
  client: SocialProviderClient;
  entry: SocialPublishEntry;
  accountId: string;
  args: Record<string, unknown>;
  idempotencyKey: string;
}): Promise<SocialPublishOutcome> {
  const entry = input.entry;
  if (
    !entry.createOperation ||
    !entry.resolveUserOperation ||
    !entry.providerUserIdArgument ||
    !entry.containerIdArgument ||
    !input.client.resolveProviderUserId ||
    !input.client.createPublishContainer
  ) {
    const record = recordSocialPublicationOutcome(input.idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record,
      reason: `The staged publish configuration for ${entry.platform} is incomplete, so nothing was posted.`,
    };
  }

  // Resolve: the provider user id for THIS connected account.
  // The connected-account id is only the execution binding —
  // it is never passed as a provider user id.
  let providerUserId: string;
  try {
    const resolved = await input.client.resolveProviderUserId({
      operation: entry.resolveUserOperation,
      accountId: input.accountId,
    });
    providerUserId = resolved.providerUserId;
    if (!providerUserId) throw new Error("Provider returned no user id.");
  } catch {
    const record = recordSocialPublicationOutcome(input.idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record,
      reason: "The account's provider user id could not be resolved, so nothing was posted.",
    };
  }
  journalSocialPublicationStage(input.idempotencyKey, { providerUserId });

  // Create: the staged object. The resolved id is injected
  // AFTER the caller's arguments, so a caller-supplied user
  // id can never override the resolved identity.
  let containerId: string;
  try {
    const created = await input.client.createPublishContainer({
      operation: entry.createOperation,
      accountId: input.accountId,
      args: { ...input.args, [entry.providerUserIdArgument]: providerUserId },
    });
    containerId = created.containerId;
    if (!containerId) throw new Error("Provider returned no container id.");
  } catch {
    const record = recordSocialPublicationOutcome(input.idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record,
      reason: "The provider rejected the post preparation. Nothing was posted.",
    };
  }
  // Journal BEFORE publishing: this write is what makes a
  // crash between the stages resumable with the same
  // container instead of a duplicate.
  journalSocialPublicationStage(input.idempotencyKey, {
    containerId,
    containerCreatedAt: Date.now(),
  });

  return publishStagedContainerAndVerify({
    client: input.client,
    entry,
    accountId: input.accountId,
    providerUserId,
    containerId,
    maxWaitSeconds: stagedMaxWaitSeconds(input.args),
    idempotencyKey: input.idempotencyKey,
  });
}

/**
 * Resumes a staged attempt whose container was journaled
 * before an interruption (a crash or process restart between
 * create and publish, or a publish whose response was lost).
 * Publishes the SAME container — never creates a second one.
 *
 * An expired container (older than the provider's staged
 * object lifetime) is an honest terminal failure: the
 * prepared post can no longer be published under this
 * attempt, and silently preparing a replacement would change
 * what was authorized. A new post is a new attempt.
 */
async function resumeStagedPublish(input: {
  client: SocialProviderClient;
  entry: SocialPublishEntry;
  accountId: string;
  idempotencyKey: string;
  record: SocialPublicationRecord;
}): Promise<SocialPublishOutcome> {
  const { record } = input;
  const containerCreatedAt = record.containerCreatedAt ?? record.createdAt;
  if (Date.now() - containerCreatedAt > SOCIAL_CONTAINER_TTL_MS) {
    const updated = recordSocialPublicationOutcome(input.idempotencyKey, { status: "failed" });
    return {
      status: "failed",
      record: updated,
      reason:
        "The prepared post expired at the provider before it could be published, so nothing was posted. A new post needs a new attempt.",
    };
  }
  return publishStagedContainerAndVerify({
    client: input.client,
    entry: input.entry,
    accountId: input.accountId,
    providerUserId: record.providerUserId!,
    containerId: record.containerId!,
    maxWaitSeconds: stagedMaxWaitSeconds(null),
    idempotencyKey: input.idempotencyKey,
  });
}

/**
 * Re-runs the verification read-back for a publication that
 * was accepted by the provider but could not be verified at
 * publish time (SOCIAL-DESIGN §6.1: published_unverified is
 * "retryable verification", never upgraded without a
 * read-back). Only a published_unverified record with a
 * provider object id can move; every other recorded state is
 * returned as-is. This never re-executes the publish — the
 * read-back is the only provider call it makes.
 */
export async function retrySocialPublishVerification(input: {
  client: SocialProviderClient;
  identity: { tenantId: string; userId: string };
  idempotencyKey: string;
}): Promise<SocialPublishOutcome | { status: "not_found"; reason: string }> {
  const record = getSocialPublication(input.identity, input.idempotencyKey);
  if (!record)
    return { status: "not_found", reason: "No publication with that key exists for this user." };
  if (record.status === "in_progress") return { status: "in_progress", record };
  if (record.status !== "published_unverified") return { status: "already_recorded", record };
  const entry = publishEntryFor(record.platform);
  if (!entry || entry.publishOperation !== record.publishOperation || !record.providerObjectId)
    return { status: "published_unverified", record, providerObjectId: record.providerObjectId };
  let verifiedUrl: string | null = null;
  try {
    const readBack = await input.client.verifyPublication({
      operation: entry.verifyOperation,
      accountId: record.accountId,
      providerObjectId: record.providerObjectId,
      idArgument: entry.verifyIdArgument ?? "id",
      urlField: entry.verifyUrlField,
    });
    verifiedUrl = readBack?.url ?? null;
  } catch {
    verifiedUrl = null;
  }
  if (!verifiedUrl)
    return { status: "published_unverified", record, providerObjectId: record.providerObjectId };
  const updated = recordSocialPublicationOutcome(record.idempotencyKey, {
    status: "verified",
    providerObjectId: record.providerObjectId,
    verifiedUrl,
  });
  return { status: "verified", record: updated ?? record, url: verifiedUrl };
}
