import { approvedReadOperations } from "@/lib/managed-apps";
import { socialAccountLister } from "@/lib/social-accounts";
import { socialPlatformLabel } from "@/lib/social-connect-card";
import {
  SOCIAL_PLATFORMS,
  type SocialPlatform,
  createSocialIntent,
  findPendingSocialIntent,
} from "@/lib/social-intents";
import { socialProviderClient } from "@/lib/social-provider";
import {
  type SocialProviderClient,
  type SocialPublishOutcome,
  executeSocialPublish,
  isPublishSuccess,
  retrySocialPublishVerification,
} from "@/lib/social-publish";
import { validateSocialPublishArgs } from "@/lib/social-publish-contract";
import { publishEntryFor } from "@/lib/social-publish-policy";
import { defaultSocialAccount, storeSocialPublishArgs } from "@/lib/social-publish-store";
import type { SocialAccountLister, SocialAccountSummary } from "@/lib/social-return";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";

/**
 * The `publish_connected_app` chat tool (blueprint §1,
 * SOCIAL-DESIGN §3) — TIER_2_PUBLISH, the publish tier's
 * model-facing surface, assembled in the chat route alongside
 * `read_connected_app` (TIER_0_READ). The read tool is not
 * extended, renamed, or re-tiered; this is a sibling.
 *
 * Classification discipline (CONN-RW-CLASS): the ONLY
 * operation this tool can execute is the platform's
 * registered publish operation, taken from the publish
 * registry — never from the caller. A caller-supplied
 * operation that is anything else (a read-tier slug, another
 * platform's publish slug, free-form text) is refused
 * outright, before any account resolution or provider call.
 *
 * Flow (design §3.2 + §5): registry → operation check →
 * argument-contract validation (pack §6.4: the caller's
 * parameters are checked against the admitted operation's
 * catalog-derived contract before ANY provider call) →
 * account resolution (0 accounts raises the connect card via
 * a pending intent; several accounts with no default raise
 * account selection the same way; an account flagged
 * auth-config-inconsistent by the lister, §6.6, is refused
 * as a publish target) → executeSocialPublish
 * (scoped authorization → idempotency claim → execute →
 * verification read-back). A post is reported as published
 * ONLY when the outcome is verified, with the genuine link
 * from the read-back.
 *
 * Provider interaction is injected in tests (fake client +
 * fake lister); production resolves the Composio-backed
 * client and lister. No import of this module can make a
 * live provider call.
 */

export interface SocialPublishToolDeps {
  client?: SocialProviderClient | null;
  lister?: SocialAccountLister | null;
}

type Identity = Pick<CallerIdentity, "tenantId" | "userId">;

function outcomePayload(
  outcome: SocialPublishOutcome | { status: "not_found"; reason: string },
): Record<string, unknown> {
  switch (outcome.status) {
    case "verified":
      return {
        status: "verified",
        url: outcome.url,
        publicationKey: outcome.record.idempotencyKey,
        // The quota pre-check warning (§6.5), when one was
        // journaled on the publication: stated with the
        // outcome, never silently dropped.
        ...(outcome.record.quotaWarning ? { quotaWarning: outcome.record.quotaWarning } : {}),
      };
    case "published_unverified":
      return {
        status: "published_unverified",
        providerObjectId: outcome.providerObjectId,
        publicationKey: outcome.record.idempotencyKey,
        ...(outcome.record.quotaWarning ? { quotaWarning: outcome.record.quotaWarning } : {}),
        note: 'The provider accepted the post but it could not be verified yet, so it is NOT counted as published. Use action "verify" with this publicationKey to check again.',
      };
    case "already_recorded":
      return outcome.record.status === "verified" && outcome.record.verifiedUrl
        ? {
            status: "verified",
            url: outcome.record.verifiedUrl,
            publicationKey: outcome.record.idempotencyKey,
            ...(outcome.record.quotaWarning ? { quotaWarning: outcome.record.quotaWarning } : {}),
            note: "This exact publish attempt was already recorded as verified; it was not published again.",
          }
        : {
            status: "already_recorded",
            recordedStatus: outcome.record.status,
            publicationKey: outcome.record.idempotencyKey,
            ...(outcome.record.quotaWarning ? { quotaWarning: outcome.record.quotaWarning } : {}),
            note: "This exact publish attempt was already recorded; it was not executed again.",
          };
    case "in_progress":
      return {
        status: "in_progress",
        publicationKey: outcome.record.idempotencyKey,
        note: "This exact publish attempt is already in progress; it was not executed again.",
      };
    case "not_found":
      return { status: "not_found", reason: outcome.reason };
    default:
      return { status: outcome.status, reason: outcome.reason };
  }
}

export function socialPublishTool(
  p: CallerIdentity,
  deps: SocialPublishToolDeps = {},
): ITool | undefined {
  const injected = deps.client !== undefined || deps.lister !== undefined;
  // Same availability gate as the read tool: without a
  // configured connector service there is nothing to publish
  // through. (Tests inject fakes and skip the gate.)
  if (!injected && !process.env.ORBA_COMPOSIO_API_KEY && !process.env.ORBA_COMPOSIO_API_KEY_FILE)
    return undefined;
  const actions = ["describe", "publish", "verify"];
  const definition = {
    name: "publish_connected_app",
    description:
      "Publish a post to a social account the user has connected (Instagram first). This is a separate, higher tier than reading connected apps: it runs ONLY the platform's registered publish operation, only for a connected account, and only when publishing to that account is authorized. A post counts as published only when the result says \"verified\" and includes its genuine link. If the account is not connected, this raises a connect card in the conversation and the task resumes automatically after the user connects — report that the connection is needed and stop; never ask for the user's password. If several accounts are connected and none is the default, the user must choose one on the card. For Instagram, parameters must satisfy the publishing contract: exactly one media source (image_url: a public JPEG URL; video_url: a public MP4 URL; image_file/video_file: a staged file reference; children: 2 to 10 container ids for a carousel), and a caption of at most 2,200 characters with at most 30 hashtags and 20 mentions. Invalid parameters are refused before anything is posted, with the violating fields named.",
    parameters: {
      type: "object",
      properties: {
        platform: { type: "string", enum: [...SOCIAL_PLATFORMS] },
        action: { type: "string", enum: actions },
        accountId: { type: "string" },
        operation: {
          type: "string",
          description:
            "Optional. When given it must be the platform's registered publish operation; read operations and any other operation are refused.",
        },
        parameters: { type: "object" },
        publicationKey: {
          type: "string",
          description:
            'For action "verify": the publicationKey returned by an earlier publish attempt.',
        },
      },
      required: ["platform", "action"],
    },
  };
  return {
    definition,
    metadata: {
      ...definition,
      category: "system",
      provider: "native",
      riskTier: "TIER_2_PUBLISH",
      isCore: true,
      keywords: ["social", "publish", "post", "instagram", "share"],
    },
    async execute(args, context) {
      const base = {
        name: definition.name,
        toolCallId: String(args._toolCallId || definition.name),
      };
      const fail = (output: string) => ({ ...base, success: false, output });
      try {
        if (context.tenantId !== p.tenantId || context.userId !== p.userId) throw new Error();
        if (!actions.includes(String(args.action))) throw new Error();
        if (context.readOnly) return fail("Publishing is not available in read-only mode.");
        const platform = String(args.platform ?? "");
        if (!(SOCIAL_PLATFORMS as readonly string[]).includes(platform))
          return fail("Unknown social platform.");
        const typedPlatform = platform as SocialPlatform;
        const label = socialPlatformLabel(platform);
        const entry = publishEntryFor(typedPlatform);

        if (args.action === "describe") {
          if (!entry)
            return fail(
              `No publish operation is registered for ${label}; publishing there is not available.`,
            );
          return {
            ...base,
            success: true,
            output: JSON.stringify({
              platform,
              ...(entry.createOperation ? { createOperation: entry.createOperation } : {}),
              publishOperation: entry.publishOperation,
              verifyOperation: entry.verifyOperation,
              operationClass: entry.operationClass,
              admission: entry.admission,
              note:
                entry.admission === "admitted"
                  ? "Publishing is admitted for this platform."
                  : "Publishing is NOT admitted for this platform yet: its provider operation set is still being verified, so publish attempts will be refused.",
            }),
          };
        }

        const identity: Identity = { tenantId: p.tenantId, userId: p.userId };
        const client = deps.client !== undefined ? deps.client : socialProviderClient(identity);
        if (!client)
          return fail("The connector service is not configured, so nothing can be published.");

        if (args.action === "verify") {
          const publicationKey = typeof args.publicationKey === "string" ? args.publicationKey : "";
          if (!publicationKey)
            return fail("A publicationKey from the earlier publish attempt is required to verify.");
          const outcome = await retrySocialPublishVerification({
            client,
            identity,
            idempotencyKey: publicationKey,
          });
          const payload = outcomePayload(outcome);
          return {
            ...base,
            success: outcome.status === "verified",
            output: JSON.stringify({ platform, ...payload }),
          };
        }

        // action === "publish"
        if (!entry)
          return fail(
            `No publish operation is registered for ${label}; publishing there is not available.`,
          );

        // Classification gate (CONN-RW-CLASS): a caller-named
        // operation must be THIS platform's registered publish
        // operation. A read-tier slug is refused as what it
        // is; anything else is refused as unregistered. No
        // account resolution, no provider call happens first.
        if (
          args.operation !== undefined &&
          args.operation !== null &&
          String(args.operation) !== ""
        ) {
          const requested = String(args.operation);
          if (requested !== entry.publishOperation) {
            const readOperations = new Set(Object.values(approvedReadOperations()));
            return fail(
              readOperations.has(requested)
                ? `${requested} is a read operation. This tool only publishes; read operations run through read_connected_app, never here.`
                : `${requested} is not the registered publish operation for ${label} (${entry.publishOperation}); it is refused.`,
            );
          }
        }

        const values = args.parameters ?? {};
        if (
          typeof values !== "object" ||
          Array.isArray(values) ||
          JSON.stringify(values).length > 12000
        )
          throw new Error();
        const publishArgs = values as Record<string, unknown>;

        // Argument-contract validation (pack §6.4): the
        // caller's arguments are checked against the admitted
        // operation's catalog-derived contract BEFORE any
        // provider call — before account resolution, before
        // the quota pre-check, before any claim. A violation
        // is a precise pre-execution refusal naming the field
        // and the constraint; nothing is stored, claimed or
        // executed for arguments the catalog cannot accept.
        if (entry.argumentContract) {
          const violations = validateSocialPublishArgs(entry.argumentContract, publishArgs);
          if (violations.length > 0) {
            return fail(
              JSON.stringify({
                status: "invalid_arguments",
                platform,
                violations,
                note: `The post parameters do not satisfy the ${label} publishing contract; nothing was posted. Fix the named fields and try again.`,
              }),
            );
          }
        }

        const lister = deps.lister !== undefined ? deps.lister : socialAccountLister();
        if (!lister)
          return fail("The connector service is not configured, so nothing can be published.");
        const accounts = await lister.listAccounts({ identity, platform });

        // Blocked-task checkpoint (§2.2/§5): store the publish
        // arguments under a reference, create-or-join the
        // pending intent for this conversation, and let the
        // connect card drive connection/selection. The
        // resumption dispatcher re-dispatches from the
        // reference after the intent is consumed.
        const raiseIntent = (accountId: string | null) => {
          // Join before storing: a re-issued blocked call
          // re-raises the intent the user is already looking
          // at (its stored args stand), instead of orphaning
          // a second args record and a second card.
          const existing = findPendingSocialIntent(identity, {
            conversationId: context.conversationId ?? "",
            platform: typedPlatform,
            operationClass: "publish",
          });
          if (existing) return existing;
          const publishArgsRef = storeSocialPublishArgs({
            identity,
            platform: typedPlatform,
            accountId,
            operationClass: "publish",
            args: publishArgs,
          });
          return createSocialIntent({
            identity,
            conversationId: context.conversationId ?? "",
            platform: typedPlatform,
            operationClass: "publish",
            taskRef: {
              runId: context.agentRunId ?? null,
              toolCallId: base.toolCallId,
              summary: `Publish a post to ${label}`,
              publishArgsRef,
            },
            accountId,
          });
        };

        const requestedAccount =
          typeof args.accountId === "string" && args.accountId ? args.accountId : null;
        let accountId: string;
        let resolvedAccount: SocialAccountSummary | undefined;
        if (requestedAccount) {
          resolvedAccount = accounts.find((account) => account.id === requestedAccount);
          if (!resolvedAccount) {
            const intent = raiseIntent(requestedAccount);
            return fail(
              JSON.stringify({
                status: "connection_required",
                platform,
                accountId: requestedAccount,
                intentId: intent.id,
                note: `The ${label} account for this publish is not connected. A connect card has been raised in the conversation; the task resumes automatically once the user connects it.`,
              }),
            );
          }
          accountId = requestedAccount;
        } else if (accounts.length === 0) {
          const intent = raiseIntent(null);
          return fail(
            JSON.stringify({
              status: "connection_required",
              platform,
              intentId: intent.id,
              note: `No ${label} account is connected. A connect card has been raised in the conversation; the task resumes automatically once the user connects.`,
            }),
          );
        } else if (accounts.length === 1) {
          accountId = accounts[0].id;
          resolvedAccount = accounts[0];
        } else {
          const fallback = defaultSocialAccount(identity, typedPlatform);
          if (fallback && accounts.some((account) => account.id === fallback)) {
            accountId = fallback;
            resolvedAccount = accounts.find((account) => account.id === fallback);
          } else {
            const intent = raiseIntent(null);
            return fail(
              JSON.stringify({
                status: "account_selection_required",
                platform,
                intentId: intent.id,
                accounts: accounts.map((account) => ({
                  id: account.id,
                  label: account.label ?? null,
                  ...(account.authConfigInconsistent ? { authConfigInconsistent: true } : {}),
                })),
                note: `Several ${label} accounts are connected and none is the default. The user chooses one on the connect card; the task resumes with the chosen account.`,
              }),
            );
          }
        }

        // Auth-config consistency (pack §6.6): an account the
        // lister flagged as connected under an auth config
        // other than the configured one is NOT silently
        // trusted as a publish target. The refusal is precise
        // and pre-execution; the remedy is reconnecting the
        // account under the current configuration. The
        // publish path's own authorization and admission
        // checks remain authoritative for everything else.
        if (resolvedAccount?.authConfigInconsistent) {
          return fail(
            JSON.stringify({
              status: "account_auth_config_inconsistent",
              platform,
              accountId,
              note: `This ${label} account was connected under a different authorization configuration than the one now configured for ${label}, so it cannot be published to. Reconnect the account to publish. Nothing was posted.`,
            }),
          );
        }

        const outcome = await executeSocialPublish({
          client,
          identity,
          platform: typedPlatform,
          accountId,
          args: publishArgs,
          // The tool call is this authorized attempt's identity
          // (§6.2): a model retry of the same call collapses
          // to the same key; a new call is a new attempt.
          clientIntentId: base.toolCallId,
          operationClass: "publish",
        });
        const payload = outcomePayload(outcome);
        return {
          ...base,
          success: isPublishSuccess(outcome),
          output: JSON.stringify({ platform, accountId, ...payload }),
        };
      } catch {
        return fail(
          "Could not publish. Check the platform connection, its authorization, and the post parameters.",
        );
      }
    },
  };
}
