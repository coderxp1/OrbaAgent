# Orba connector marketplace pilot

## Staging scope

The marketplace reads native toolkit metadata from Composio using its standard API. It filters out deprecated or local toolkits and provides search, categories, pagination, status and disconnection without embedding a fixed marketplace in the client. A one-hour server cache deduplicates refreshes within each web process. A prior snapshot can serve for up to 24 hours during a provider outage. Entries can be discovered independently of whether Orba has approved authentication or execution for them.

Managed OAuth is enabled for GitHub, Notion, Google Calendar and Slack on expressly listed pilot tenants. Orba creates a private Composio session and obtains a hosted Connect Link at the user's request. Managed authentication lets Composio resolve or create the applicable configuration. Existing explicit Auth Config overrides remain supported for providers that need another OAuth app, scopes, branding, a provider API key, or service credentials. Orba derives the connection owner from the server-validated tenant and user IDs. Listing, reading and disconnecting operate only on that owner's eligible private connections. A callback query string does not confirm that an account connected. Orba checks live provider state instead. [Managed session connections](https://docs.composio.dev/docs/sessions/connections) · [Programmatic Auth Configs](https://docs.composio.dev/docs/authentication/programmatic-auth-configs)

Orba's natural-language tool lists the current account's approved connected apps and retrieves the current input schema for each approved read operation. Execution pins the authorized account ID, validates owner and provider, and reserves a database allowance before making the provider call. The pilot tracks attempted calls per UTC day and the outcome for each operation. Audit tables are accessible only to the backend and carry no OAuth secrets, prompts, tool parameters, or content returned by providers. A configured allowance and the usage migration are required for pilot execution. Discovery and consent-link generation do not count as executed reads in Orba.

| Pilot connector | Approved operation | Authorization detail |
| --- | --- | --- |
| GitHub | List repositories accessible to the signed-in GitHub user | Organization OAuth approval may be required for private repositories |
| Notion | Search shared pages | The user must choose pages the integration can access |
| Google Calendar | List visible calendar events | Workspace app restrictions and Google consent policy may apply |
| Slack | Search messages with a query | Use the Slack user toolkit and the workspace's OAuth approval flow |

Existing native MCP, registered custom MCP tools and direct integrations remain independent. Web and desktop share the authenticated marketplace page. The staged Electron shell opens the allowlisted Composio OAuth host in the system browser and refreshes the marketplace when the user returns. The new installer and the public site require separate promotion.

## Secure VPS setup

Store the raw project key in a regular file outside the repository. Use a private device and an SSH session to the VPS. The production web image runs as the Node user in group 1000. This example creates the secret once and refuses to replace an existing key. It uses hidden terminal input and passes the key through standard input. Run each line in the same Bash session.

```bash
sudo install -d -o root -g root -m 0700 /etc/orba/secrets
sudo -v
read -r -s -p 'Composio project key: ' orba_composio_input
printf '\n'
if [[ -n "$orba_composio_input" ]]; then
  printf '%s\n' "$orba_composio_input" | sudo sh -c 'umask 077; set -C; cat > /etc/orba/secrets/composio.key && chown root:1000 /etc/orba/secrets/composio.key && chmod 0440 /etc/orba/secrets/composio.key'
fi
unset orba_composio_input
```

Paste only the value after the equals sign from a labeled API-key export. The file is read by the server through the read-only mount defined in `docker-compose.composio.yml`. That overlay is deliberately opt-in. The API key is absent from process environment dumps, source, build context and the browser. Restrict host access to the key and rotate it in Composio if exposed. Recreate the web container after a file replacement so the bind mount uses the current file. A project-scoped key is preferred to an organization key. The account flow requires connected-account access, tool metadata and execution, and session operations if using managed OAuth. [Composio key scopes](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions)

Before promoting the overlay, apply `20261202_0006_connector_usage.sql` to the target test Supabase project. Set `ORBA_COMPOSIO_PILOT_TENANTS` with the verified pilot tenant IDs and set `ORBA_COMPOSIO_MAX_CALLS_PER_UTC_DAY` to the approved account allowance. In this application each Supabase user's UUID is their tenant ID. Use a separate Composio project or separate test user records for test credentials. Confirm the authenticated web callback on the intended domain. A successful authorization has to be followed by a real scoped read and disconnection in each app. Run the same flow from the Electron release candidate. Keep the public installer and the live compose project on their current versions until those checks pass.

## Usage and commercial rollout

The published Platform rates show $29/month for Pro, with $29 in monthly credit and no rollover. Hobby advertises 100,000 calls per month, of which up to 20,000 are on managed OAuth apps. Pro publishes $0.0003 per additional eligible tool call for own-app/API-key/MCP usage. Managed-app rates vary, triggers have separate pricing, and Instant Tools can pass through provider costs. Published API rate limits are 2,000 requests per minute on Hobby and 10,000 on Pro across the organization. Providers also impose separate quotas. Count API requests, actual tool executions and billable provider operations separately. Honor Retry-After, cap organization spend in the Composio dashboard and use Orba admission limits for each tenant. [Platform pricing](https://composio.dev/pricing/platform) · [API rate limits](https://docs.composio.dev/reference/rate-limits)

The public Terms expressly mention commercial access and also exclude certain resale and commercial uses of the platform or its contents. Obtain written confirmation of Orba's customer-facing embedded use and applicable plan terms before offering the full catalog. Review retention and any DPA or zero-data-retention requirements. Verify each provider's scopes, consent/app review, customer admin approval and branding requirements before enabling it. Google Workspace and YouTube have additional platform data policies. [Composio Terms](https://composio.dev/terms) · [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy) · [YouTube API developer policies](https://developers.google.com/youtube/terms/developer-policies)

Expand in tiers. Add a reviewed toolkit and operation to ORBA_COMPOSIO_APPROVED_READS as a JSON object keyed by canonical toolkit slug. It augments the managed pilot for the same tenant allowlist. Additions are deployed only after authenticating the provider, verifying the operation is read-only, and checking scope and costs. First validate GitHub, Notion, Google Calendar and Slack. Next add approved reads for Gmail, Google Drive, Discord and Shopify. Review Instagram, Facebook, LinkedIn and YouTube individually for account-type restrictions, app review, scopes and publishing policy. Custom OAuth Auth Configs can be provisioned by API after the required provider app credentials and callback settings exist. Discoverability alone should never grant customer credentials or production execution permission.

For unattended jobs, persist the verified tenant/user, selected connection, operation, authorized purpose, and execution budget with the job. At dispatch, rederive its owner, recheck active connection and tool policy, reserve usage and stop in an authorization-required state if the connection is revoked. Tool annotations can help classify operations, but Orba should independently approve paid, sensitive, write, destructive and public-posting actions. Use durable dispatch IDs before enabling retries for mutations. This branch integrates connector operations into web chat. General background-task dispatch and guided approvals still need integration and verification.

## Validation boundary

The connected Platform project returned 2,141 catalog entries. The filtered marketplace displayed 2,135 toolkits across 98 categories. Staging browser checks covered search and pagination in desktop Chromium and mobile WebKit. An Electron integration test covered the system-browser handoff. An isolated Composio pilot identity and Orba staging independently obtained private hosted authorization links for the four providers. The project had no Auth Configs before the probes, and Composio created the four managed Auth Configs automatically. Pending fixture connections were cleaned up. A customer's provider consent, real read and disconnection still need validation before rollout. The key, usage database migration, compose overlay and desktop build have not been activated in production.
