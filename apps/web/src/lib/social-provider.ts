import { composioClient } from "@/lib/composio-platform";
import { connectorOwner } from "@/lib/managed-apps";
import {
  SocialProviderAlreadyPublishedError,
  type SocialProviderClient,
} from "@/lib/social-publish";

/**
 * The production SocialProviderClient (blueprint §1,
 * SOCIAL-DESIGN §3.2 steps 6–7, §6.1) — the publish tier's
 * execute call site, adapted from the Composio client the
 * same way social-accounts.ts adapts the account lister.
 * Tests never use this module: they inject fakes into
 * executeSocialPublish, so no test can make a live provider
 * call.
 *
 * Discipline mirrors managedApps().read(): the operation
 * spec is retrieved and validated before execution (exact
 * slug, not deprecated, toolkit matching the operation's own
 * platform prefix), and execution is bound to the caller's
 * connector owner and the concrete connected account id.
 *
 * Admission caveat (PROVIDER-CAPABILITY-MATRIX §1): the
 * registry entry is `to-verify`, so executeSocialPublish
 * refuses before this client is ever called. The argument
 * and response shapes below are the live-catalog-verified
 * ones (SOCIAL-ADMISSION-INSTAGRAM.md §1): the staged
 * container flow, the `ig_media_id` read-back argument, the
 * object-id and permalink fields. What remains for the test
 * account to confirm is the read-back response's exact
 * nesting under Composio's execution envelope (§1.3) — if it
 * differs, this adapter is where the correction lands.
 *
 * Metering note: the read path reserves budget through the
 * read-shaped RPC in connector-usage.ts. The publish tier's
 * write sibling (SOCIAL-DESIGN §3.2 step 5, separate daily
 * cap) does not exist yet, so this adapter does NOT call the
 * read reservation — metering a publish as a read would be
 * exactly the misclassification CONN-RW-CLASS forbids. The
 * social_publications ledger is the publish audit record
 * until the write RPC lands.
 */

interface Identity {
  tenantId: string;
  userId: string;
}

/** The toolkit an operation belongs to, by the slug
 *  convention the read path's toolkit() derivation uses:
 *  the segment before the first underscore, lowercased
 *  (INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH → instagram). */
function toolkitForOperation(operation: string): string {
  return operation.split("_")[0]?.toLowerCase() ?? "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The created object's id from a publish response. The
 *  candidate fields are the provider's conventional id
 *  spellings; admission must confirm the real one. A
 *  response with no parseable id cannot be admitted
 *  (SOCIAL-DESIGN §6.1 step 1) and fails the publish. */
function extractProviderObjectId(data: unknown): string | null {
  const record = asRecord(data);
  if (!record) return null;
  for (const key of ["id", "media_id", "post_id", "mediaId"]) {
    if (typeof record[key] === "string" && record[key]) return record[key] as string;
  }
  for (const value of Object.values(record)) {
    const nested = asRecord(value);
    if (!nested) continue;
    for (const key of ["id", "media_id", "post_id"]) {
      if (typeof nested[key] === "string" && nested[key]) return nested[key] as string;
    }
  }
  return null;
}

/** The genuine link from a verification read-back response:
 *  a URL field OF THE RESPONSE (§6.1 — never constructed by
 *  string templating here).
 *
 *  When the registry entry names the platform's field
 *  (`urlField` — Facebook's FACEBOOK_GET_POST carries the
 *  link as `permalink_url`, the Graph API spelling,
 *  SOCIAL-ADMISSION-FACEBOOK.md §1.3), that field ALONE is
 *  authoritative for the platform: the generic fields are
 *  other platforms' spellings, and one of them is actively
 *  wrong for Facebook — a post object's `link` field names
 *  the URL the post SHARES, not the post's own link, so
 *  accepting it would report the shared URL as the
 *  publication's verified link. The named field is read at
 *  the response's top level and one level of nesting down,
 *  the same tolerance extractProviderObjectId extends to
 *  object ids, because the read-back's exact nesting under
 *  the execution envelope is a test-account confirmation
 *  item (SOCIAL-ADMISSION-FACEBOOK.md §7).
 *
 *  With no named field (Instagram), the generic candidate
 *  list below applies, exactly as before — Instagram's
 *  read-back carries its link as `permalink`. */
function extractVerifiedUrl(data: unknown, urlField?: string): string | null {
  const record = asRecord(data);
  if (!record) return null;
  if (urlField) {
    for (const candidate of [record, ...Object.values(record)]) {
      const entry = asRecord(candidate);
      const value = entry?.[urlField];
      if (typeof value === "string" && /^https?:\/\//.test(value)) return value;
    }
    return null;
  }
  for (const key of ["permalink", "url", "link"]) {
    const value = record[key];
    if (typeof value === "string" && /^https?:\/\//.test(value)) return value;
  }
  return null;
}

/** The account's publishing quota from a quota-operation
 *  response (INSTAGRAM_GET_IG_USER_CONTENT_PUBLISHING_LIMIT):
 *  `quota_usage` and `config.quota_total`, list-wrapped
 *  under `data.data[0]` (SOCIAL-ADMISSION-INSTAGRAM.md
 *  §1.4); a bare object carrying the same fields is accepted
 *  too. Returns null when the response carries no usable
 *  figures — the caller must treat that as "quota unknown",
 *  never as "quota available". */
function extractPublishQuota(data: unknown): { usage: number; total: number } | null {
  const record = asRecord(data);
  if (!record) return null;
  const candidates: unknown[] = [record];
  if (Array.isArray(record.data)) candidates.push(record.data[0]);
  candidates.push(asRecord(record.data));
  for (const candidate of candidates) {
    const entry = asRecord(candidate);
    if (!entry) continue;
    const usage = entry.quota_usage;
    const config = asRecord(entry.config);
    const total = config?.quota_total;
    if (
      typeof usage === "number" &&
      Number.isFinite(usage) &&
      typeof total === "number" &&
      Number.isFinite(total)
    )
      return { usage, total };
  }
  return null;
}

/** Detects the provider's double-publish protection in a
 *  failed execution result (Instagram: publishing the same
 *  container twice returns HTTP 409, SOCIAL-ADMISSION-
 *  INSTAGRAM.md §1.2). Scans the failure payload — the result
 *  itself and its error/data members — for a 409 status/code
 *  or an explicit already-published message, and extracts the
 *  published media id when the payload carries one. A payload
 *  that does not clearly report the double-publish condition
 *  is NOT detected: an ordinary provider rejection must stay
 *  an ordinary failure. */
function alreadyPublishedMediaId(result: unknown): { detected: boolean; mediaId: string | null } {
  const candidates: unknown[] = [result];
  const record = asRecord(result);
  if (record) candidates.push(record.error, record.data);
  for (const candidate of candidates) {
    const payload = asRecord(candidate);
    if (!payload) {
      if (typeof candidate === "string" && /already (?:been )?published/i.test(candidate))
        return { detected: true, mediaId: null };
      continue;
    }
    const status = payload.status ?? payload.code ?? payload.status_code;
    const message = [payload.message, payload.error, payload.detail]
      .filter((value): value is string => typeof value === "string")
      .join(" ");
    if (status === 409 || status === "409" || /already (?:been )?published/i.test(message)) {
      return { detected: true, mediaId: extractProviderObjectId(payload) };
    }
  }
  return { detected: false, mediaId: null };
}

export function socialProviderClient(identity: Identity): SocialProviderClient | null {
  const resolved = composioClient();
  if (!resolved) return null;
  // Aliased after the guard so the closures below keep the
  // non-null narrowing (composioClient's return type includes
  // undefined as well as null).
  const client: NonNullable<typeof resolved> = resolved;
  const owner = connectorOwner(identity);

  async function validatedSpec(operation: string) {
    const spec = await client.tools.retrieve(operation);
    if (
      spec.slug !== operation ||
      spec.is_deprecated ||
      spec.toolkit.slug.toLowerCase() !== toolkitForOperation(operation)
    )
      throw new Error("Unavailable provider operation.");
    return spec;
  }

  async function executeOperation(
    operation: string,
    accountId: string,
    args: Record<string, unknown>,
  ) {
    const spec = await validatedSpec(operation);
    return client.tools.execute(operation, {
      user_id: owner,
      connected_account_id: accountId,
      arguments: args,
      version: spec.version,
    });
  }

  return {
    async executePublish({ operation, accountId, args }) {
      const result = await executeOperation(operation, accountId, args);
      if (!result.successful) {
        // The double-publish protection is evidence, not a
        // rejection: surface it as its own error so the
        // publish path routes it to verification instead of
        // recording a failure (or worse, retrying).
        const already = alreadyPublishedMediaId(result);
        if (already.detected) throw new SocialProviderAlreadyPublishedError(already.mediaId);
        throw new Error("The provider rejected the publish.");
      }
      const providerObjectId = extractProviderObjectId(result.data);
      if (!providerObjectId) throw new Error("Provider returned no object id.");
      return { providerObjectId };
    },
    async resolveProviderUserId({ operation, accountId }) {
      // The resolve operation takes no required arguments: the
      // connected account IS the identity being resolved
      // (INSTAGRAM_GET_USER_INFO resolves "me"), and its
      // response carries the provider user id as its object
      // id. The connected-account id itself is only the
      // execution binding — never an argument value.
      const result = await executeOperation(operation, accountId, {});
      if (!result.successful) throw new Error("The provider could not resolve the account.");
      const providerUserId = extractProviderObjectId(result.data);
      if (!providerUserId) throw new Error("Provider returned no user id.");
      return { providerUserId };
    },
    async createPublishContainer({ operation, accountId, args }) {
      const result = await executeOperation(operation, accountId, args);
      if (!result.successful) throw new Error("The provider rejected the post preparation.");
      const containerId = extractProviderObjectId(result.data);
      if (!containerId) throw new Error("Provider returned no container id.");
      return { containerId };
    },
    async readPublishQuota({ operation, accountId }) {
      // The quota operation takes no required arguments: the
      // connected account is the account being measured.
      const result = await executeOperation(operation, accountId, {});
      if (!result.successful) throw new Error("The provider could not read the publishing quota.");
      const quota = extractPublishQuota(result.data);
      if (!quota) throw new Error("Provider returned no usable publishing quota.");
      return quota;
    },
    async verifyPublication({ operation, accountId, providerObjectId, idArgument, urlField }) {
      const result = await executeOperation(operation, accountId, {
        [idArgument]: providerObjectId,
      });
      if (!result.successful) return null;
      const url = extractVerifiedUrl(result.data, urlField);
      return url ? { url } : null;
    },
  };
}
