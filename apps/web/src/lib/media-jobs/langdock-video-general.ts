import { createHash, randomUUID } from "node:crypto";
import {
  LANGDOCK_VIDEO_PROVIDER,
  type MediaJobScope,
  type MediaJobStore,
} from "@orbaagent/agent-runtime/durable-media-jobs";
import { extractVideoDurationSeconds, extractVideoOrientation } from "@orbaagent/orchestrator";
import { prepareLangdockVideo } from "./langdock-video";
import { deliverLangdockVideoBrief } from "./langdock-video-dispatch";

/**
 * Generalized Langdock/HeyGen video requests (pilot mode `general`).
 *
 * Where the one-render pilot accepts a single byte-identical prompt, this
 * path accepts a natural request from any authenticated user in an enabled
 * tenant and turns it into the same kind of bounded Video Studio brief:
 * exactly one HeyGen Create video agent submission, no retries, no status
 * polling from the submission turn. Everything downstream — journal,
 * read-only status reconciliation, verified MP4 ingest, in-chat delivery —
 * is the pilot's existing machinery, unchanged.
 *
 * Admission control is Orba-side and journal-based:
 *  - Tenancy: only tenants listed in ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS
 *    (comma-separated IDs, or `*` for every tenant) may submit. Unset means
 *    no tenant is enabled.
 *  - Approval: every submission journals its own per-request approval
 *    record BEFORE transmission; the journal's unique
 *    (tenant, trace, tool-call) index consumes it atomically, exactly like
 *    the one-shot acceptance approval.
 *  - Duplicates: an identical request (same normalized fingerprint) that
 *    is still in flight in the same conversation is refused; an identical
 *    request completed within the duplicate window returns the existing
 *    video instead of spending another render.
 *  - Limits: a per-tenant daily submission limit applies ONLY when the
 *    deployment configures one (ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT,
 *    optionally overridden per tenant by the JSON map
 *    ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS). Unset means Orba imposes no
 *    numeric allowance of its own; the provider's own limits still apply.
 *    No allowance is hard-coded here as a product decision. An explicit 0
 *    disables new submissions entirely for the tenant (the acceptance-window
 *    configuration; delivery, reconciliation and follow-ups for existing
 *    jobs are unaffected).
 *
 * Reference images: when the user attached an image, its tenant artifact
 * URL is named in the brief and the agent is instructed to upload it via
 * HeyGen's asset upload before creating the video, failing the submission
 * visibly if the upload fails. See the pilot doc for the honest limitation
 * of provider-side fetching of Orba artifact URLs.
 */

export interface VideoRequestParams {
  prompt: string;
  durationSeconds: number;
  aspectRatio: "9:16" | "16:9";
  narration: boolean;
  music: boolean;
  /** Burned-in subtitles/captions. Defaults to following the narration choice. */
  subtitles: boolean;
  /** Spoken/subtitle language named by the user (e.g. "Spanish"), when stated. */
  language?: string;
  referenceImageUrl?: string;
}

export const DEFAULT_VIDEO_DURATION_SECONDS = 30;
export const DEFAULT_DUPLICATE_WINDOW_MS = 10 * 60_000;

const narrationOff =
  /\bno narration\b|\bwithout (a )?narration\b|\bno voice ?over\b|\bwithout (a )?voice ?over\b|\bsin narraci[óo]n\b|\bsin voz en off\b/i;
const musicOff =
  /\bno (background )?music\b|\bwithout (background )?music\b|\bsin m[úu]sica\b|\bno soundtrack\b/i;
const subtitlesOff =
  /\bno (subtitles|captions)\b|\bwithout (subtitles|captions)\b|\bsin subt[íi]tulos\b/i;
const subtitlesOn =
  /\bwith (subtitles|captions)\b|\badd (subtitles|captions)\b|\bsubtitles on\b|\bcaptions on\b|\bcon subt[íi]tulos\b|\bsubtitulos\b|\bsubtitles\b|\bcaptions\b/i;

/** Languages a request can name, normalized to the English display name. */
const languageNames: Record<string, string> = {
  english: "English",
  spanish: "Spanish",
  español: "Spanish",
  german: "German",
  deutsch: "German",
  french: "French",
  français: "French",
  italian: "Italian",
  italiano: "Italian",
  portuguese: "Portuguese",
  português: "Portuguese",
  dutch: "Dutch",
};
const languagePattern =
  /\b(?:in|en|auf|em)\s+(english|spanish|español|german|deutsch|french|français|italian|italiano|portuguese|português|dutch)\b/i;

/**
 * Explicit duration in a request. The orchestrator's extractor is capped
 * at 30s (a GPU-pipeline convention), so an explicit "45 seconds" /
 * "90-second" is read here first and passed through as asked — the
 * provider enforces its own duration limits and reports them as errors.
 */
function explicitDurationSeconds(prompt: string): number | undefined {
  const match =
    prompt.match(/\b(\d{1,3})\s*-\s*(?:seconds?|secs?)\b/i) ??
    prompt.match(/\b(\d{1,3})\s+(?:seconds?|secs?)\b/i) ??
    prompt.match(/\b(\d{1,3})s\b/i);
  if (!match) return undefined;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Parse a natural video request into submission parameters. */
export function parseVideoRequest(text: string, referenceImageUrl?: string): VideoRequestParams {
  const prompt = text.trim();
  const orientation = extractVideoOrientation(prompt);
  const narration = !narrationOff.test(prompt);
  const languageMatch = prompt.match(languagePattern);
  const language = languageMatch ? languageNames[languageMatch[1].toLowerCase()] : undefined;
  return {
    prompt,
    durationSeconds:
      explicitDurationSeconds(prompt) ??
      extractVideoDurationSeconds(prompt) ??
      DEFAULT_VIDEO_DURATION_SECONDS,
    aspectRatio: orientation === "horizontal" ? "16:9" : "9:16",
    narration,
    music: !musicOff.test(prompt),
    // Subtitles default to following narration; an explicit mention wins.
    subtitles: subtitlesOff.test(prompt) ? false : subtitlesOn.test(prompt) ? true : narration,
    ...(language ? { language } : {}),
    ...(referenceImageUrl ? { referenceImageUrl } : {}),
  };
}

/** Normalized identity of a request, for duplicate detection. */
export function videoRequestFingerprint(params: VideoRequestParams): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        prompt: params.prompt.replace(/\s+/g, " ").trim().toLowerCase(),
        durationSeconds: params.durationSeconds,
        aspectRatio: params.aspectRatio,
        narration: params.narration,
        music: params.music,
        subtitles: params.subtitles,
        language: params.language ?? null,
        referenceImageUrl: params.referenceImageUrl ?? null,
      }),
    )
    .digest("hex");
}

/** The bounded Video Studio brief for a generalized request. */
export function buildGeneralVideoBrief(params: VideoRequestParams): string {
  const lines = [
    "Submit exactly one render using the HeyGen Create video agent action in Video Agent Standard mode.",
    `Create a ${params.durationSeconds}-second, ${params.aspectRatio} video, targeting ${
      params.aspectRatio === "9:16" ? "1080 × 1920" : "1920 × 1080"
    }.`,
    params.narration
      ? `Use professional narration${params.language ? ` in ${params.language}` : ""} that fits the creative brief.`
      : "Do not add narration or voiceover.",
    params.music
      ? "Add background music that fits the creative brief."
      : "Do not add background music.",
    params.subtitles
      ? `Burn in subtitles${params.language ? ` in ${params.language}` : ""} for all spoken words.`
      : "Do not add subtitles or captions.",
  ];
  if (params.referenceImageUrl) {
    lines.push(
      `The user supplied a reference image: ${params.referenceImageUrl}`,
      "Upload it with the HeyGen asset upload action first and use it as the visual reference for this video. If the asset upload fails, do not create the video without the image; return the provider error instead.",
    );
  }
  lines.push(
    `Creative brief from the user: ${params.prompt}`,
    "Do not use Seedance, retry submission, or poll for status.",
    "Return immediately with one JSON object: {session_id, video_id}. Use null for an unavailable ID.",
    "If the action fails, return one JSON object with the actual provider error_code and error_message.",
  );
  return lines.join("\n");
}

/** Tenants enabled for general video requests; unset enables nobody. */
export function langdockGeneralEnabledForTenant(
  tenantId: string,
  raw: string | undefined = process.env.ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS,
): boolean {
  if (!raw) return false;
  const tenants = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return tenants.includes("*") || tenants.includes(tenantId);
}

/**
 * The deployment-configured per-tenant daily submission limit, or
 * undefined when the deployment has not set one (Orba then imposes no
 * numeric allowance of its own).
 */
export function langdockDailyLimitForTenant(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const map = env.ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS;
  if (map) {
    try {
      const parsed = JSON.parse(map) as Record<string, unknown>;
      const value = parsed?.[tenantId];
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
    } catch {
      // A malformed map falls back to the single-value setting below.
    }
  }
  const single = Number(env.ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT);
  return Number.isInteger(single) && single >= 0 && env.ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT !== undefined
    ? single
    : undefined;
}

/** How long a completed identical request is reused instead of resubmitted. */
export function langdockDuplicateWindowMs(
  raw: string | undefined = process.env.ORBA_LANGDOCK_VIDEO_DUPLICATE_WINDOW_MS,
): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_DUPLICATE_WINDOW_MS;
}

export function startOfUtcDayMs(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export interface GeneralVideoSubmission {
  requestId: string | null;
  conversationId: string | null;
  traceId: string;
  params: VideoRequestParams;
}

export interface GeneralVideoDeps {
  deliver?: typeof deliverLangdockVideoBrief;
  now?: () => number;
}

/**
 * Admit and submit one generalized video request. Returns the user-facing
 * outcome text (the chat route streams it verbatim), covering refusal
 * (limit, duplicate in flight), reuse (identical recent completion), and
 * the submission result itself.
 */
export async function submitGeneralVideo(
  store: MediaJobStore,
  scope: MediaJobScope,
  submission: GeneralVideoSubmission,
  deps: GeneralVideoDeps = {},
): Promise<string> {
  const now = deps.now ?? Date.now;
  const fingerprint = videoRequestFingerprint(submission.params);

  const limit = langdockDailyLimitForTenant(scope.tenantId);
  if (limit !== undefined) {
    const used = store.countProviderJobsSince(
      scope.tenantId,
      LANGDOCK_VIDEO_PROVIDER,
      startOfUtcDayMs(now()),
    );
    if (used >= limit)
      return `This workspace has reached its daily video limit (${limit} submissions per day, set by the deployment). No render was submitted. Try again tomorrow.`;
  }

  if (submission.conversationId) {
    const siblings = store
      .findForConversation(scope, submission.conversationId)
      .filter(
        (job) =>
          job.provider === LANGDOCK_VIDEO_PROVIDER &&
          job.arguments.requestFingerprint === fingerprint,
      );
    const inFlight = siblings.find(
      (job) => job.status === "running" || job.status === "interrupted" || job.status === "delivered",
    );
    if (inFlight)
      return `That exact video request is already in progress (job ${inFlight.jobId}). Orba did not submit a duplicate — ask me about its progress any time.`;
    const windowMs = langdockDuplicateWindowMs();
    const recent = siblings.find(
      (job) =>
        job.status === "completed" &&
        job.completedAt !== null &&
        now() - job.completedAt < windowMs,
    );
    if (recent?.artifact)
      return `You already generated this exact video a few minutes ago: [View Generated Video](${recent.artifact.url}) Orba did not spend another render on it.`;
  }

  // Per-request approval record: the job row itself, created before
  // transmission and consumed atomically by the journal's unique
  // (tenant, trace, tool-call) index — the same pattern as the one-shot
  // acceptance approval, with a fresh approval ID per request.
  const approvalId = `orba-video-studio-general-${randomUUID()}`;
  const job = prepareLangdockVideo(store, {
    ...scope,
    requestId: submission.requestId,
    conversationId: submission.conversationId,
    traceId: submission.traceId,
    toolCallId: approvalId,
    arguments: { ...submission.params, requestFingerprint: fingerprint, approvalId },
  });
  store.recordJobEvent({
    jobId: job.jobId,
    eventType: "submitted",
    detail: { parameters: { ...submission.params }, approval: "per-request" },
  });
  const deliver = deps.deliver ?? deliverLangdockVideoBrief;
  return deliver(store, scope, job, buildGeneralVideoBrief(submission.params));
}

const imageExtension = /\.(png|jpe?g|webp|gif|bmp)$/i;

/**
 * Resolve the reference image for a request from the chat route's
 * (already tenant-validated) attachments. Returns the tenant artifact URL
 * of the first image attachment; `unusable` when attachments exist but
 * none is a usable image — the caller must then fail visibly rather than
 * silently dropping the user's image.
 */
export function referenceImageFromAttachments(
  attachments: unknown,
  tenantId: string,
): { url?: string; unusable?: boolean } {
  if (!Array.isArray(attachments) || attachments.length === 0) return {};
  let sawAttachment = false;
  for (const attachment of attachments as Array<{
    artifactId?: unknown;
    type?: unknown;
    name?: unknown;
  }>) {
    if (!attachment || typeof attachment.artifactId !== "string") continue;
    sawAttachment = true;
    let reference: { w?: unknown; b?: unknown; p?: unknown };
    try {
      reference = JSON.parse(Buffer.from(attachment.artifactId, "base64url").toString("utf8"));
    } catch {
      continue;
    }
    if (reference.w !== tenantId || typeof reference.b !== "string" || typeof reference.p !== "string")
      continue;
    const isImage =
      (typeof attachment.type === "string" && attachment.type.startsWith("image/")) ||
      imageExtension.test(reference.p) ||
      (typeof attachment.name === "string" && imageExtension.test(attachment.name));
    if (!isImage) continue;
    const appUrl = (
      process.env.NEXT_PUBLIC_API_URL ||
      process.env.ORBA_WEB_URL ||
      "https://orbaagent.dev"
    ).replace(/\/+$/, "");
    return {
      url: `${appUrl}/api/artifacts/${encodeURIComponent(reference.w)}/${encodeURIComponent(reference.b)}/${encodeURIComponent(reference.p)}`,
    };
  }
  return sawAttachment ? { unusable: true } : {};
}
