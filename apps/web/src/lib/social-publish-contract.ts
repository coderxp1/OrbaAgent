import type { SocialPublishArgumentContract } from "@/lib/social-publish-policy";

/**
 * Validation of caller-supplied publish arguments against
 * the registry entry's catalog-derived argument contract
 * (SOCIAL-ADMISSION-INSTAGRAM.md §6.4, second half).
 *
 * The publish tool runs this BEFORE any provider call —
 * before account resolution, before the quota pre-check,
 * before the idempotency claim — so an argument set the
 * provider's catalog schema cannot accept is refused here,
 * precisely, instead of failing opaquely at the provider
 * after side effects (a burned container, a spent claim).
 * Every violation names the field and the constraint it
 * broke; all violations are reported together so the caller
 * can fix the post in one pass.
 *
 * Only caller content arguments are validated. The publish
 * flow's own injected arguments (the resolved provider user
 * id, the staged object id, the processing wait) are not in
 * the caller's argument set at validation time and are not
 * this module's concern.
 */

export interface SocialPublishArgumentViolation {
  /** The argument the violation is about ("media" for the
   *  media-source requirement itself, which no single
   *  argument owns). */
  field: string;
  /** The constraint the argument broke, stated in the
   *  catalog's terms. */
  constraint: string;
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Hashtags in a caption: a `#` (or its URL-encoded form
 *  `%23`, which the create operation's field description
 *  specifies) starting a word, at the start of the caption
 *  or after whitespace. */
function countHashtags(caption: string): number {
  return (caption.match(/(?:^|\s)(?:#|%23)[\p{L}\p{N}_]+/gu) ?? []).length;
}

/** Mentions in a caption: an `@` starting a username (word
 *  characters and dots, per the provider's username rules),
 *  at the start of the caption or after whitespace. */
function countMentions(caption: string): number {
  return (caption.match(/(?:^|\s)@[\p{L}\p{N}_.]+/gu) ?? []).length;
}

function validateUrlMediaSource(
  contract: SocialPublishArgumentContract,
  field: string,
  value: unknown,
  violations: SocialPublishArgumentViolation[],
): void {
  const extensions = contract.mediaUrlExtensions?.[field];
  if (typeof value !== "string") {
    violations.push({ field, constraint: "must be a URL string" });
    return;
  }
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    violations.push({
      field,
      constraint: "must be a publicly fetchable http(s) URL the provider can fetch directly",
    });
    return;
  }
  if (extensions && extensions.length > 0) {
    const path = url.pathname.toLowerCase();
    if (!extensions.some((extension) => path.endsWith(extension))) {
      violations.push({
        field,
        constraint: `must point to a file ending in ${extensions.join(" or ")}`,
      });
    }
  }
}

function validateFileMediaSource(
  contract: SocialPublishArgumentContract,
  field: string,
  value: unknown,
  violations: SocialPublishArgumentViolation[],
): void {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.name !== "string" ||
    !record.name ||
    typeof record.mimetype !== "string" ||
    !record.mimetype ||
    typeof record.s3key !== "string" ||
    !record.s3key
  ) {
    violations.push({
      field,
      constraint: "must be a staged file reference object with name, mimetype and s3key",
    });
    return;
  }
  const requiredMimetype = contract.mediaFileMimetypes?.[field];
  if (requiredMimetype && record.mimetype !== requiredMimetype) {
    violations.push({
      field,
      constraint: `mimetype must be ${requiredMimetype}`,
    });
  }
}

/**
 * Validates `args` against `contract`. Returns every
 * violation found; an empty array means the arguments
 * satisfy the contract. Deterministic order: the
 * media-source requirement (or, for a media-less contract,
 * the content requirement), per-source shape in contract
 * order, URL arguments, carousel bounds, media type,
 * caption, then the free-text limits.
 */
export function validateSocialPublishArgs(
  contract: SocialPublishArgumentContract,
  args: Record<string, unknown>,
): SocialPublishArgumentViolation[] {
  const violations: SocialPublishArgumentViolation[] = [];

  if (contract.mediaSourceArguments.length > 0) {
    // Exactly one media source (catalog §1.1: at least one of
    // the media arguments must be provided; two competing
    // sources do not describe one post).
    const presentSources = contract.mediaSourceArguments.filter((field) => isPresent(args[field]));
    if (presentSources.length === 0) {
      violations.push({
        field: "media",
        constraint: `exactly one media source is required: one of ${contract.mediaSourceArguments.join(", ")}`,
      });
    } else if (presentSources.length > 1) {
      violations.push({
        field: presentSources.join(", "),
        constraint: "exactly one media source may be given; these were all provided",
      });
    }
  } else if (contract.contentArguments && contract.contentArguments.length > 0) {
    // A media-less publish operation (Facebook's feed post):
    // the catalog requires content instead — at least one of
    // the content arguments non-empty. Content arguments may
    // be combined (a link with a message is one post), so
    // there is no exactly-one rule here.
    const presentContent = contract.contentArguments.filter((field) => isPresent(args[field]));
    if (presentContent.length === 0) {
      violations.push({
        field: "content",
        constraint: `at least one content argument is required and must be non-empty: one of ${contract.contentArguments.join(", ")}`,
      });
    }
  }

  // Per-source shape, in contract order.
  for (const field of contract.mediaSourceArguments) {
    if (!isPresent(args[field])) continue;
    const value = args[field];
    if (contract.mediaUrlExtensions && Object.hasOwn(contract.mediaUrlExtensions, field)) {
      validateUrlMediaSource(contract, field, value, violations);
    } else if (contract.mediaFileMimetypes && Object.hasOwn(contract.mediaFileMimetypes, field)) {
      validateFileMediaSource(contract, field, value, violations);
    }
  }

  // URL arguments (Facebook's `link`): the same publicly
  // fetchable http(s) check as a URL media source, without
  // a file-extension constraint (the argument is not in
  // mediaUrlExtensions, so no extension rule applies).
  for (const field of contract.urlArguments ?? []) {
    if (!isPresent(args[field])) continue;
    validateUrlMediaSource(contract, field, args[field], violations);
  }

  // Carousel bounds: the carousel argument is an array of
  // staged-object ids whose length the catalog bounds.
  if (contract.carouselArgument && isPresent(args[contract.carouselArgument])) {
    const field = contract.carouselArgument;
    const value = args[field];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
      violations.push({
        field,
        constraint: "must be an array of staged-object id strings",
      });
    } else {
      const min = contract.carouselMinItems;
      const max = contract.carouselMaxItems;
      if ((min !== undefined && value.length < min) || (max !== undefined && value.length > max)) {
        violations.push({
          field,
          constraint: `must contain between ${min ?? 0} and ${max ?? "unbounded"} items; got ${value.length}`,
        });
      }
    }
  }

  // Media type: only the catalog's accepted values;
  // deprecated values are refused by name.
  if (contract.mediaTypeArgument && isPresent(args[contract.mediaTypeArgument])) {
    const field = contract.mediaTypeArgument;
    const value = args[field];
    if (typeof value !== "string" || !(contract.mediaTypeValues ?? []).includes(value)) {
      violations.push({
        field,
        constraint: `must be one of ${(contract.mediaTypeValues ?? []).join(", ")}`,
      });
    }
  }

  // Caption limits: length, hashtags, mentions — each
  // checked independently so one refusal names every broken
  // limit, and each boundary is exact (at the limit passes).
  if (
    contract.captionArgument &&
    args[contract.captionArgument] !== undefined &&
    args[contract.captionArgument] !== null
  ) {
    const field = contract.captionArgument;
    const value = args[field];
    if (typeof value !== "string") {
      violations.push({ field, constraint: "must be a string" });
    } else {
      if (
        contract.captionMaxCharacters !== undefined &&
        value.length > contract.captionMaxCharacters
      ) {
        violations.push({
          field,
          constraint: `must be at most ${contract.captionMaxCharacters} characters; got ${value.length}`,
        });
      }
      if (contract.captionMaxHashtags !== undefined) {
        const hashtags = countHashtags(value);
        if (hashtags > contract.captionMaxHashtags) {
          violations.push({
            field,
            constraint: `must contain at most ${contract.captionMaxHashtags} hashtags; got ${hashtags}`,
          });
        }
      }
      if (contract.captionMaxMentions !== undefined) {
        const mentions = countMentions(value);
        if (mentions > contract.captionMaxMentions) {
          violations.push({
            field,
            constraint: `must contain at most ${contract.captionMaxMentions} mentions; got ${mentions}`,
          });
        }
      }
    }
  }

  // Free-text length caps.
  for (const [field, limit] of Object.entries(contract.textArgumentLimits ?? {})) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      violations.push({ field, constraint: "must be a string" });
    } else if (value.length > limit) {
      violations.push({
        field,
        constraint: `must be at most ${limit} characters; got ${value.length}`,
      });
    }
  }

  return violations;
}
