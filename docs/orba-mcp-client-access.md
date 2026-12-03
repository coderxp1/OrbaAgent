# Orba MCP client access

The production resource is `https://orbaagent.dev/api/mcp`. Sign in to Orba from the same deployment as the endpoint and create an access token on the MCP settings page. Supply the token using the Authorization Bearer header. It expires after one hour and is scoped to the issuing user's projects. For the private staging workspace, open Orba MCP settings and select Create MCP key. Use the staging endpoint with this key. The key is shown once, stays active across restarts, and has no expiration. Revoke MCP key disables it immediately. The staging deployment enables this with ORBA_MCP_KEYS_DB_FILE on its own persistent volume.

POST defaults to JSON responses. Use `/api/mcp?stream=1` with `Accept: application/json, text/event-stream` for a short SSE response to each request. Both modes use the same tool and authorization rules. Notifications return 202. This server's authenticated GET returns 405 because it does not offer an unsolicited event feed. [MCP transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## Client OAuth rollout

The existing Google sign-in authenticates Orba website users. External MCP OAuth is a separate flow. The production Supabase authorization-server discovery endpoint returned 404 during validation. The available operator credential previously received 403 from the Auth configuration endpoint.

Implement and test the Supabase client consent page and a single preregistered test client before enabling the production OAuth server. Publish protected-resource metadata when the authorization server is ready. Validate token signature, issuer, expiry, audience for the Orba MCP resource, and project-read permission. Verify that the authenticated OAuth subject resolves to the correct Orba account and validate rejection of another resource's token and of access to another user's projects. Keep open client registration disabled until it is needed and tested. [Supabase MCP authentication](https://supabase.com/docs/guides/auth/oauth-server/mcp-authentication) · [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

## Dashboard authorization audit

The private pilot already covered GitHub, Notion, Google Calendar, Slack, Gmail, and Google Drive. Managed authorization link generation and current provider read operations were checked for Outlook Calendar, Teams, Asana, Box, Linear, SharePoint, and Salesforce. Outlook and Outlook Calendar share one dashboard connector. For this pilot, its Orba operation is calendar event listing. Teams uses joined-team listing and Salesforce uses SOSL search. Consent and real reads with the user's provider accounts require separate validation. Public connector previews stay separate from the private pilot.

## Alternative provider tests

The official HeyGen endpoint returned HTTP 403 with Cloudflare error 1010 before sending an OAuth challenge. The same was observed from staging and a separate client. Staging also received 403 for the OAuth discovery endpoints. The response identifies an edge security policy. The rule and any supported onboarding exception remain unconfirmed. The eight-tool official API adapter stays available in source. Its generation path requires separate approval.

Linear's read-only endpoint is `https://mcp.linear.app/mcp/readonly`. Staging received its OAuth challenge and retrieved protected-resource and authorization server metadata. A public client was registered with PKCE and the staging callback and requests only the `read` scope. A Linear workspace member must complete consent to validate real account tool discovery. Notion also returned a valid OAuth challenge and discovery metadata. The GitHub hosted MCP returned an OAuth challenge. These provider checks are separate from the Composio connected-account pilot.

For personal servers in private staging, enter a public HTTPS Streamable HTTP URL in External servers and choose no authentication, an API key, or a Bearer token. For configured OAuth providers, select the provider and continue to the consent screen. Credentials are encrypted and scoped to the owner and exact endpoint. Approved tools can be enabled individually. Disconnect deletes connection-owned credentials in Orba. Provider-side access can also be revoked in the provider's own settings.

Custom endpoint access on private staging is controlled by `ORBA_MCP_HUB_CUSTOM_ENDPOINTS`. Public IPv4 DNS is pinned for each request, private and reserved addresses are rejected, and HTTPS redirects are disabled. Orba hosts and operator-denied addresses are excluded. Tool execution still requires approval. Background jobs also require an explicit read policy and the background agent grant.
