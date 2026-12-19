# Orba Connectors staging

The web workspace and the Electron workspace window use the same Connectors page. It presents featured apps, search, category filters, connected apps and a management dialog under the Orba wordmark. The full discovered app catalog remains searchable. Preview cards explain that setup and validation are pending. Available and connected cards describe the approved Orba operation and direct users to the external consent screen for the actual authorization scopes. Customers use their Orba and provider accounts. They do not need a Composio developer account or key.

The connector directory keeps the existing managed OAuth operations, custom server controls, native MCP path and direct integrations in place. The Connected view includes enabled and disabled customer-provided servers when the workspace Hub is configured. The existing custom connections screen retains provider-specific grants and tool approvals. HeyGen, direct integrations and third-party plugins still need adapter-specific configuration and end-to-end verification before Orba can display them as executable connections. The downloadable Desktop installer remains a separate release with its own authentication and billing gates.

## OAuth branding and commercial terms

| Surface | Branding route |
| --- | --- |
| Orba Web and Desktop | Orba controls the directory and the management dialogs. Users sign in to their Orba account. |
| Hosted authorization screen | Composio's project settings support an Orba logo, app title and theme. This setting applies to every hosted flow in the project. Composio Cloud continues to use `connect.composio.dev`. |
| Provider consent screen | GitHub, Notion, Google Calendar and Slack must use Orba-owned OAuth apps to display the Orba publisher identity. Their consent scopes and recognition remain controlled by the provider. The existing server-side Auth Config override accepts a provider configuration once it is provisioned. Existing users would explicitly reconnect to grant that new app access. |
| Authorization domain | The standard cloud options retain the provider and Composio callback hosts. Composio documents a deployment hostname for BYOC. Confirm pricing, attribution and the supported callback arrangement before ordering it. |

Register purpose-built OAuth apps with the narrowest scopes and named test users before requesting any provider production approval. Google Calendar sensitive scopes can require verification. GitHub documents the difference between OAuth scopes and GitHub App permissions. Confirm the app type supported by the chosen Auth Config. Notion requires the user to choose the content shared with a public connection. Slack distribution and customer workspace approval apply to app installation. Review the application branding with each provider and preserve its consent and required disclosures. [Composio white labeling](https://docs.composio.dev/docs/authentication/white-labeling-authentication) · [Google verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification) · [GitHub scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) · [Notion authorization](https://developers.notion.com/docs/authorization) · [Slack OAuth](https://docs.slack.dev/authentication/installing-with-oauth/)

The Platform pricing page lists basic logo and name branding on every plan. Advanced styling costs $0.30 once per connection on the $29-per-month Pro plan and is included with quoted Enterprise pricing. For example, advanced styling for 1,000 new connections would cost $300 before tool usage. Managed-app and own-OAuth execution rates depend on the plan and provider, and direct execution has its own allowance. The December 2 commercial inquiry asked about paid Orba Basic and Pro embedding, agreement requirements and attribution. A written response is pending. Confirm permitted branding, any fees, redistribution terms and the DPA before rollout. [Platform plans](https://composio.dev/pricing/platform) · [Terms](https://composio.dev/terms) · [DPA](https://composio.dev/legal/dpa)

## Execution evidence

The Pro pilot's real GitHub authorization was active. The staged persistent worker completed a bounded repository list and recorded a successful audit event. A separate synthetic account referencing that same connection stopped at authorization-required with zero provider calls. No repository data was printed. Slack's previous authorization expired. Notion and Google Calendar had not started consent when the staging account was checked.

The directory advertises the tested read-only capabilities first. Notion edits, GitHub writes, scheduling, Slack messages and commerce mutations require separate per-tool authorization and audit validation before becoming available. A durable background job can execute a pinned approved read. Complete multi-agent write workflows remain unvalidated.

## Builds and validation

Private web staging runs `0376f4a`, image `sha256:8d5861971be7602771f1a02e7da848e081b2125a0096f5656e546cb4d256e1c5`. Desktop Connectors appears in staging source commit `b186c38`. Chromium and mobile WebKit verified the responsive featured grid, search, category selection, details and connected view. The Electron workspace opened a production-mode local web build using fixture sign-in and the live catalog. The public Desktop installer and production web deployment were untouched.
