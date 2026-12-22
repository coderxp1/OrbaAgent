import { SOCIAL_PLATFORMS, type SocialPlatform } from "@/lib/social-intents";

/**
 * The social publish registry (blueprint §1, SOCIAL-DESIGN §3).
 *
 * Publishing is a SEPARATELY CLASSIFIED tier, never an edit to
 * the read allowlist (finding CONN-RW-CLASS): read operations
 * live in managed-apps.ts (`builtInReads` /
 * `ORBA_COMPOSIO_APPROVED_READS`, TIER_0_READ); publish
 * operations live ONLY here, are executed only by the publish
 * path in social-publish.ts (TIER_2_PUBLISH), and the read path
 * refuses any operation registered here (the cross-check in
 * managed-apps.ts `approvedReads()`), so a write can never
 * execute classified as a read even if an operator misconfigures
 * the read allowlist with a publish slug.
 *
 * Admission honesty (PROVIDER-CAPABILITY-MATRIX §1): Instagram's
 * publish/verify operation set was established from the live
 * Composio catalog by the admission evidence phase
 * (SOCIAL-ADMISSION-INSTAGRAM.md, 2026-12-11): publishing is
 * Meta's two-step container model — create a media container,
 * publish the container, verify by read-back — and the earlier
 * proposed slugs were wrong (INSTAGRAM_CREATE_POST is a
 * deprecated publish-step-only operation; INSTAGRAM_GET_POST
 * does not exist). The built-in entry now carries the verified
 * operation set, but admission stays "to-verify": a test
 * account proof is still outstanding, so the publish path
 * REFUSES non-admitted entries. An entry becomes admitted only
 * when an operator registers it through
 * ORBA_COMPOSIO_APPROVED_PUBLISHES after admission — the
 * registry never upgrades itself.
 */

export type SocialPublishAdmission = "admitted" | "to-verify";

/**
 * The caller-facing argument contract of an entry's create
 * operation, derived from the provider's catalog schema for
 * that operation (for Instagram:
 * SOCIAL-ADMISSION-INSTAGRAM.md §1.1). The publish tool
 * validates the caller's arguments against this contract
 * BEFORE any provider call (pack §6.4): a violation is a
 * precise pre-execution refusal naming the field and the
 * constraint, never a provider round-trip that fails
 * opaquely — and never a silent pass of arguments the
 * catalog says the operation cannot accept.
 *
 * The contract constrains only CALLER-supplied content
 * arguments. Arguments the publish flow itself supplies
 * (the resolved provider user id, the staged object id, the
 * processing wait) are not caller arguments and are not
 * validated here.
 */
export interface SocialPublishArgumentContract {
  /** The arguments that can carry the post's media. Exactly
   *  one must be present with a usable value — the catalog
   *  requires a media source, and two sources make the post
   *  ambiguous. Empty for platforms whose registered publish
   *  operation carries text/link content rather than media
   *  (Facebook's feed post): those entries state their
   *  catalog content requirement through `contentArguments`
   *  instead. */
  mediaSourceArguments: string[];
  /** The content arguments of a media-less publish
   *  operation, of which the catalog requires at least one
   *  non-empty (Facebook's CREATE_POST: "At least one of
   *  `message` or `link` must be non-empty"). Unlike media
   *  sources, content arguments may be combined — a link
   *  post with a message is one post, not an ambiguity.
   *  Consulted only when `mediaSourceArguments` is empty. */
  contentArguments?: string[];
  /** Arguments that, when present, must be publicly
   *  fetchable http(s) URLs (Facebook's `link`). Validated
   *  with the same URL check as URL media sources, without
   *  a file-extension constraint. */
  urlArguments?: string[];
  /** Media-source arguments whose value is a public URL,
   *  mapped to the file extensions the provider accepts for
   *  it (lowercase, dot included). The URL must be http(s):
   *  the provider fetches it directly, so it must be
   *  publicly fetchable. */
  mediaUrlExtensions?: Record<string, string[]>;
  /** Media-source arguments whose value is a staged file
   *  reference object ({ name, mimetype, s3key }), mapped
   *  to the mimetype the provider requires for it. */
  mediaFileMimetypes?: Record<string, string>;
  /** The caption argument and its catalog limits. Hashtags
   *  and mentions are counted in the caption text. */
  captionArgument?: string;
  captionMaxCharacters?: number;
  captionMaxHashtags?: number;
  captionMaxMentions?: number;
  /** The carousel argument: an array of staged-object ids
   *  whose length the catalog bounds. Also one of the media
   *  sources — a carousel post's media IS its children. */
  carouselArgument?: string;
  carouselMinItems?: number;
  carouselMaxItems?: number;
  /** The media-type argument and the values the catalog
   *  accepts for it (deprecated values are refused). */
  mediaTypeArgument?: string;
  mediaTypeValues?: string[];
  /** Free-text arguments with a catalog length cap, mapped
   *  argument → maximum characters. */
  textArgumentLimits?: Record<string, number>;
}

export interface SocialPublishEntry {
  platform: SocialPlatform;
  /** The provider write operation that creates the staged
   *  object a later publish step acts on (Instagram: the media
   *  container), for platforms whose publish flow is staged
   *  (create → publish → verify). Absent for single-step
   *  platforms, whose publish operation executes directly.
   *  Class "publish", always — creating the staged object is
   *  a provider write. */
  createOperation?: string;
  /** The provider write operation. Class "publish", always. */
  publishOperation: string;
  /** The provider READ operation used to verify a publication
   *  by read-back (SOCIAL-DESIGN §6.1). Executed through the
   *  caller's injected verify client, never templated into a
   *  URL by this code. */
  verifyOperation: string;
  /** The argument name the verify operation takes the created
   *  object's id under (Instagram's read-back takes
   *  `ig_media_id`). Defaults to "id". */
  verifyIdArgument?: string;
  /** The response field the verify read-back carries the
   *  created object's genuine link under, when the platform's
   *  spelling is not one the adapter's generic list reads
   *  (Facebook's FACEBOOK_GET_POST returns the link as
   *  `permalink_url`, the Graph API spelling —
   *  SOCIAL-ADMISSION-FACEBOOK.md §1.3, §6 item 1). The
   *  response-side twin of verifyIdArgument: a property of
   *  the platform's verified operation set, named here so
   *  the adapter can treat it as authoritative for this
   *  platform. Absent (Instagram), the adapter's generic
   *  field list applies unchanged. */
  verifyUrlField?: string;
  /** The provider READ operation that resolves the connected
   *  account's provider-side user id (Instagram:
   *  INSTAGRAM_GET_USER_INFO), for staged platforms whose
   *  create/publish operations require that id as an argument.
   *  The Composio connected-account id is never passed as a
   *  provider user id. */
  resolveUserOperation?: string;
  /** The argument name the create/publish operations take
   *  the resolved provider user id under (Instagram:
   *  `ig_user_id`). Part of the verified operation set, like
   *  verifyIdArgument. */
  providerUserIdArgument?: string;
  /** The argument name the publish operation takes the
   *  staged object id under (Instagram: `creation_id`). */
  containerIdArgument?: string;
  /** The provider READ operation that reports the account's
   *  publishing quota (Instagram:
   *  INSTAGRAM_GET_IG_USER_CONTENT_PUBLISHING_LIMIT), for
   *  the pre-publish quota check (pack §6.5). A read, like
   *  the verify operation — never a publish operation. */
  quotaOperation?: string;
  /** The catalog-derived contract the publish tool validates
   *  caller arguments against before any provider call
   *  (pack §6.4). A property of the platform's verified
   *  operation set, like the execution-shape fields above. */
  argumentContract?: SocialPublishArgumentContract;
  operationClass: "publish";
  admission: SocialPublishAdmission;
}

/**
 * Code-reviewed built-in entries. Instagram first (§1), then
 * Facebook (§2). Instagram's operation set is the
 * live-catalog-verified one (SOCIAL-ADMISSION-INSTAGRAM.md
 * §1): container create → container publish → read-back by
 * media id, with the numeric IG user id resolved through
 * INSTAGRAM_GET_USER_INFO. Facebook's is the
 * live-catalog-verified one (SOCIAL-ADMISSION-FACEBOOK.md
 * §1): a single-step feed post — FACEBOOK_CREATE_POST
 * publishes directly and returns the post id, verified by
 * read-back through FACEBOOK_GET_POST — because the catalog
 * has no staged/container model for Facebook. Neither entry
 * is admitted — both test-account proofs are outstanding —
 * so the publish path refuses them until an operator admits
 * them through the env mechanism below.
 */
const builtInPublishes: Record<string, SocialPublishEntry> = {
  instagram: {
    platform: "instagram",
    createOperation: "INSTAGRAM_POST_IG_USER_MEDIA",
    publishOperation: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH",
    verifyOperation: "INSTAGRAM_GET_IG_MEDIA",
    verifyIdArgument: "ig_media_id",
    resolveUserOperation: "INSTAGRAM_GET_USER_INFO",
    providerUserIdArgument: "ig_user_id",
    containerIdArgument: "creation_id",
    quotaOperation: "INSTAGRAM_GET_IG_USER_CONTENT_PUBLISHING_LIMIT",
    // The §1.1 catalog schema as a caller-argument contract:
    // exactly one media source; JPEG image URLs and MP4
    // video URLs (publicly fetchable); staged file
    // references with the matching mimetype; caption ≤ 2,200
    // characters, ≤ 30 hashtags, ≤ 20 mentions; carousel
    // children 2–10; media_type limited to the catalog's
    // non-deprecated values (VIDEO is refused); alt_text
    // ≤ 1,000 characters.
    argumentContract: {
      mediaSourceArguments: ["image_url", "image_file", "video_url", "video_file", "children"],
      mediaUrlExtensions: { image_url: [".jpg", ".jpeg"], video_url: [".mp4"] },
      mediaFileMimetypes: { image_file: "image/jpeg", video_file: "video/mp4" },
      captionArgument: "caption",
      captionMaxCharacters: 2200,
      captionMaxHashtags: 30,
      captionMaxMentions: 20,
      carouselArgument: "children",
      carouselMinItems: 2,
      carouselMaxItems: 10,
      mediaTypeArgument: "media_type",
      mediaTypeValues: ["REELS", "CAROUSEL", "STORIES"],
      textArgumentLimits: { alt_text: 1000 },
    },
    operationClass: "publish",
    admission: "to-verify",
  },
  facebook: {
    platform: "facebook",
    // Single-step platform (SOCIAL-ADMISSION-FACEBOOK.md
    // §1): no createOperation — FACEBOOK_CREATE_POST
    // publishes the feed post directly and returns its id.
    // The catalog's separate photo, multi-photo, video and
    // reel operations are NOT carried by this entry: the
    // registry models one publish operation per platform,
    // and the text/link feed post is the platform's base
    // publish. Admitting those operations needs a registry
    // extension, not a configuration value (evidence pack,
    // headline finding 5 and §6 item 3).
    publishOperation: "FACEBOOK_CREATE_POST",
    verifyOperation: "FACEBOOK_GET_POST",
    // The read-back takes the post id under `post_id`, in
    // the provider's composite "{page_id}_{post_id}" form
    // (the form the publish operation returns).
    verifyIdArgument: "post_id",
    // The read-back carries the post's genuine link as
    // `permalink_url` — in the operation's default field
    // set (§1.3) and the only link field that names the
    // POST (a Facebook post object's `link` field, when
    // present, names the URL the post shares). Without
    // this field named here, no Facebook publication could
    // ever reach verified (§6 item 1).
    verifyUrlField: "permalink_url",
    // The §1.1 catalog schema as a caller-argument
    // contract: the operation carries text/link content,
    // not media, so there are no media sources; the
    // catalog requires at least one of message/link
    // non-empty, a link must be an http(s) URL, and the
    // message must be a string. The catalog states NO
    // length cap for the message, so none is recorded
    // here — importing Instagram's 2,200-character figure
    // would fabricate a constraint the Facebook catalog
    // does not carry. The required page_id is a targeting
    // argument the caller supplies from the account's
    // managed Pages (FACEBOOK_LIST_MANAGED_PAGES); it is
    // not a content argument and is not validated here.
    argumentContract: {
      mediaSourceArguments: [],
      contentArguments: ["message", "link"],
      urlArguments: ["link"],
      captionArgument: "message",
    },
    operationClass: "publish",
    admission: "to-verify",
  },
};

const OPERATION_PATTERN = /^[A-Z][A-Z0-9_]{1,199}$/;
const ARGUMENT_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Platforms whose verified publish flow is staged: a
 * configured admission for one of these MUST carry the
 * three-operation schema (create, publish, verify). The old
 * two-slot shape cannot express the flow — admitting it would
 * either publish nothing or misreport an unpublished staged
 * object as a publication — so it is refused for these
 * platforms (see configuredPublishes).
 */
const CREATE_STAGE_REQUIRED_PLATFORMS: ReadonlySet<string> = new Set(["instagram"]);

/**
 * Operator-registered publishes (the admission mechanism):
 * ORBA_COMPOSIO_APPROVED_PUBLISHES is a JSON object mapping a
 * social platform slug to its operation set:
 * { createOperation?, publishOperation, verifyOperation,
 *   verifyIdArgument?, verifyUrlField?, resolveUserOperation?,
 *   providerUserIdArgument?, containerIdArgument?,
 *   quotaOperation? }.
 * Validation is strict: the platform must be one of the nine
 * §1 platforms and every supplied operation must be a
 * well-formed slug, distinct from the entry's other
 * operations. A configured entry is an ADMITTED entry —
 * configuring it is the operator's admission decision,
 * recorded as such.
 *
 * Two refinements over the original two-slot schema:
 * - Staged platforms (CREATE_STAGE_REQUIRED_PLATFORMS) must
 *   be configured with the three-operation schema. The old
 *   two-slot shape for such a platform is REFUSED with a
 *   warning and the entry is skipped — the built-in
 *   (non-admitted) entry stays in effect, so nothing can
 *   execute under a schema that cannot express the verified
 *   flow. Other platforms' shapes are unaffected.
 * - The execution-shape fields (verifyIdArgument,
 *   verifyUrlField, resolveUserOperation,
 *   providerUserIdArgument, containerIdArgument), the quota
 *   operation and the argument contract are properties of
 *   the platform's verified operation set, so when an
 *   operator entry omits them they are inherited from the
 *   platform's built-in entry rather than silently
 *   reverting to defaults. The
 *   argument contract is never operator-supplied: it is the
 *   catalog's schema, not a policy choice.
 */
function configuredPublishes(): Record<string, SocialPublishEntry> {
  const rawText = process.env.ORBA_COMPOSIO_APPROVED_PUBLISHES;
  if (!rawText) return {};
  const raw: unknown = JSON.parse(rawText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid social publish policy.");
  const entries: Record<string, SocialPublishEntry> = {};
  for (const [platform, value] of Object.entries(raw)) {
    if (!(SOCIAL_PLATFORMS as readonly string[]).includes(platform))
      throw new Error("Invalid social publish policy.");
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid social publish policy.");
    const fields = value as Record<string, unknown>;
    const {
      createOperation,
      publishOperation,
      verifyOperation,
      verifyIdArgument,
      verifyUrlField,
      resolveUserOperation,
      providerUserIdArgument,
      containerIdArgument,
      quotaOperation,
    } = fields;
    if (
      typeof publishOperation !== "string" ||
      !OPERATION_PATTERN.test(publishOperation) ||
      typeof verifyOperation !== "string" ||
      !OPERATION_PATTERN.test(verifyOperation) ||
      publishOperation === verifyOperation ||
      (createOperation !== undefined &&
        (typeof createOperation !== "string" ||
          !OPERATION_PATTERN.test(createOperation) ||
          createOperation === publishOperation ||
          createOperation === verifyOperation)) ||
      (quotaOperation !== undefined &&
        (typeof quotaOperation !== "string" ||
          !OPERATION_PATTERN.test(quotaOperation) ||
          quotaOperation === publishOperation ||
          quotaOperation === verifyOperation ||
          quotaOperation === createOperation)) ||
      (verifyIdArgument !== undefined &&
        (typeof verifyIdArgument !== "string" || !ARGUMENT_PATTERN.test(verifyIdArgument))) ||
      (verifyUrlField !== undefined &&
        (typeof verifyUrlField !== "string" || !ARGUMENT_PATTERN.test(verifyUrlField))) ||
      (resolveUserOperation !== undefined &&
        (typeof resolveUserOperation !== "string" ||
          !OPERATION_PATTERN.test(resolveUserOperation))) ||
      (providerUserIdArgument !== undefined &&
        (typeof providerUserIdArgument !== "string" ||
          !ARGUMENT_PATTERN.test(providerUserIdArgument))) ||
      (containerIdArgument !== undefined &&
        (typeof containerIdArgument !== "string" || !ARGUMENT_PATTERN.test(containerIdArgument)))
    )
      throw new Error("Invalid social publish policy.");
    if (CREATE_STAGE_REQUIRED_PLATFORMS.has(platform) && createOperation === undefined) {
      // The two-slot shape cannot express this platform's
      // verified staged flow. Refuse the admission for this
      // platform only, with a clear warning; the built-in
      // non-admitted entry remains in effect.
      console.warn(
        `Refusing social publish admission for ${platform}: its verified publish flow is staged (create, publish, verify), so ORBA_COMPOSIO_APPROVED_PUBLISHES must configure createOperation, publishOperation and verifyOperation for it. The two-operation shape admits nothing; ${platform} remains not admitted.`,
      );
      continue;
    }
    const builtIn = Object.hasOwn(builtInPublishes, platform)
      ? builtInPublishes[platform]
      : undefined;
    const inheritedVerifyIdArgument =
      verifyIdArgument !== undefined ? verifyIdArgument : builtIn?.verifyIdArgument;
    const inheritedVerifyUrlField =
      verifyUrlField !== undefined ? verifyUrlField : builtIn?.verifyUrlField;
    const inheritedResolveUserOperation =
      resolveUserOperation !== undefined ? resolveUserOperation : builtIn?.resolveUserOperation;
    const inheritedProviderUserIdArgument =
      providerUserIdArgument !== undefined
        ? providerUserIdArgument
        : builtIn?.providerUserIdArgument;
    const inheritedContainerIdArgument =
      containerIdArgument !== undefined ? containerIdArgument : builtIn?.containerIdArgument;
    const inheritedQuotaOperation =
      quotaOperation !== undefined ? quotaOperation : builtIn?.quotaOperation;
    entries[platform] = {
      platform: platform as SocialPlatform,
      ...(createOperation !== undefined ? { createOperation } : {}),
      publishOperation,
      verifyOperation,
      ...(inheritedVerifyIdArgument !== undefined
        ? { verifyIdArgument: inheritedVerifyIdArgument }
        : {}),
      ...(inheritedVerifyUrlField !== undefined
        ? { verifyUrlField: inheritedVerifyUrlField }
        : {}),
      ...(inheritedResolveUserOperation !== undefined
        ? { resolveUserOperation: inheritedResolveUserOperation }
        : {}),
      ...(inheritedProviderUserIdArgument !== undefined
        ? { providerUserIdArgument: inheritedProviderUserIdArgument }
        : {}),
      ...(inheritedContainerIdArgument !== undefined
        ? { containerIdArgument: inheritedContainerIdArgument }
        : {}),
      ...(inheritedQuotaOperation !== undefined ? { quotaOperation: inheritedQuotaOperation } : {}),
      // The argument contract always comes from the built-in
      // entry: it is the catalog's schema for the platform's
      // operation set, and an operator admission value cannot
      // widen or drop it.
      ...(builtIn?.argumentContract ? { argumentContract: builtIn.argumentContract } : {}),
      operationClass: "publish",
      admission: "admitted",
    };
  }
  return entries;
}

/** The full publish registry: built-ins overlaid by operator
 *  admissions (an operator entry for a platform replaces the
 *  built-in proposal for that platform). */
export function publishRegistry(): Record<string, SocialPublishEntry> {
  return { ...builtInPublishes, ...configuredPublishes() };
}

export function publishEntryFor(platform: string): SocialPublishEntry | null {
  const registry = publishRegistry();
  return Object.hasOwn(registry, platform) ? registry[platform] : null;
}

/** Every operation slug registered as a publish (or its verify
 *  read-back) operation, across built-in and configured
 *  entries. The read path's CONN-RW-CLASS cross-check refuses
 *  the publish operations; verify operations remain reads and
 *  are listed separately so callers can tell them apart. The
 *  create operation of a staged entry is a provider WRITE, so
 *  it is registered as a publish operation too — it must never
 *  execute classified as a read. */
export function publishRegisteredOperations(): {
  publish: ReadonlySet<string>;
  verify: ReadonlySet<string>;
} {
  const publish = new Set<string>();
  const verify = new Set<string>();
  for (const entry of Object.values(publishRegistry())) {
    if (entry.createOperation) publish.add(entry.createOperation);
    publish.add(entry.publishOperation);
    verify.add(entry.verifyOperation);
    // The quota operation is a read the publish path performs
    // before a staged publish; it is listed with the verify
    // reads so the two sets together name every operation the
    // publish tier can execute.
    if (entry.quotaOperation) verify.add(entry.quotaOperation);
  }
  return { publish, verify };
}

/** True when the slug is registered as a PUBLISH operation.
 *  Such a slug must never execute through the read path. */
export function isPublishRegisteredOperation(operation: string): boolean {
  return publishRegisteredOperations().publish.has(operation);
}
