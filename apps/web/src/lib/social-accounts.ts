import { composioClient } from "@/lib/composio-platform";
import { configuredConnectorAuthConfig, connectorOwner } from "@/lib/managed-apps";
import type { SocialAccountLister, SocialAccountSummary } from "@/lib/social-return";

/**
 * Production account lister for the social return flow
 * (SOCIAL-DESIGN §2.4 step 2).
 *
 * managedApps().accounts() cannot serve social platforms: it
 * maps toolkit slugs through the READ allowlist, and social
 * platforms are deliberately not read apps (CONN-RW-CLASS tier
 * separation). This lister instead matches the toolkit slug
 * directly against the requested platform, applying the same
 * ownership discipline as accounts(): ACTIVE only, PRIVATE
 * only, the row's user must be the caller's connector owner,
 * shared accounts and disabled auth configs are excluded.
 *
 * Auth-config consistency (pack §6.6): accounts() also
 * requires a listed account's auth_config.id to be the auth
 * config configured for the app — the same configuration
 * canConnectSocial admits new connections under. This lister
 * applies that same configuration, but SURFACES a mismatch
 * instead of dropping the account: a row connected under a
 * different (e.g. revoked or foreign) auth config, or listed
 * while no auth config is configured for the platform at
 * all, is returned with `authConfigInconsistent: true`. The
 * account is not hidden (its existence is a fact the user
 * may need to act on — reconnecting is the remedy), and it
 * is not silently trusted either: the publish tool refuses
 * to publish to a flagged account, and the publish-time
 * authorization/admission checks stay authoritative.
 *
 * Labels: the connected-account rows carry no trustworthy
 * provider-side display label in the fields this codebase
 * already relies on, so label stays null rather than inventing
 * one; the card names accounts by id until admission
 * (capability matrix step 4) establishes a label source.
 */
export function socialAccountLister(): SocialAccountLister | null {
  const client = composioClient();
  if (!client) return null;
  return {
    async listAccounts({ identity, platform }) {
      const owner = connectorOwner(identity);
      const configuredAuthConfig = configuredConnectorAuthConfig(platform);
      const entries: SocialAccountSummary[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.connectedAccounts.list({
          user_ids: [owner],
          account_type: "PRIVATE",
          statuses: ["ACTIVE"],
          limit: 100,
          cursor,
        });
        for (const row of page.items) {
          if (
            row.toolkit.slug.toLowerCase() === platform &&
            row.auth_config.is_disabled !== true &&
            row.user_id === owner &&
            row.status === "ACTIVE" &&
            row.experimental?.account_type !== "SHARED"
          )
            entries.push({
              id: row.id,
              label: null,
              ...(configuredAuthConfig === undefined || row.auth_config.id !== configuredAuthConfig
                ? { authConfigInconsistent: true }
                : {}),
            });
        }
        cursor = page.next_cursor || undefined;
        if (cursor && cursors.has(cursor)) throw new Error("Repeated connector cursor");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return entries;
    },
  };
}
