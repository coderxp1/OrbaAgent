# Langdock specialist preparation

Orba's Agents catalog can identify native agents and company-managed specialists by stable Orba IDs. An authenticated router resolves a catalog entry on the server, checks tenant and user eligibility, and calls the corresponding provider adapter. Native agents continue using Orba inference and installed skills. The Langdock pilot adapter uses the existing MCP Hub transport, protected credentials, and encrypted store. The adapter returns bounded plain text as evidence for Orba's normal project workflow. Orba controls KVM, connectors, assets, and publication. Customer prompts cannot set the upstream endpoint, credential, MCP tool or provider agent ID.

The owner-only Settings page at /app/settings/agents checks the configured specialist and shows local budget reservations. Credentials and policy stay in the protected server configuration. Discovery uses MCP find_agent with the exact configured name and requires a matching agent ID. The hosted endpoint may not report the agent enabled state. No Chat registration is present. Invocation accepts one caller's explicitly selected task brief at a time and opens a separate MCP session for each. Orba owns conversation storage. Add a bounded, authenticated project excerpt only when routing is approved.

The current picker reads the shared catalog shape for native profiles and searches names, categories and capabilities. Native selection still adds task framing to the Chat draft. The external entry is disabled and excluded from the picker. For future activation, resolve `@mentions` and automatic delegation to the same authenticated server lookup. Apply administrative enablement and plan allowances before dispatch. Persist agent execution records by tenant, user and task, and use those records for history and usage reporting. Keep provider options and secrets server-side.

## Dedicated workspace key

1. A Langdock workspace admin creates a fresh agent using the [specialist instructions](orba-creative-director-specialist.md). Keep knowledge, integrations, subagents and actions empty. Publish it and record the agent ID from its editor URL.
2. Under [Workspace Settings → Products → API](https://app.langdock.com/settings/workspace/products/api), use **Create API key**, choose **Agent API** scope, and omit other scopes. This is a workspace service account credential.
3. Open the specialist's **Share** menu, find the workspace key by name, and share only this specialist with it. Creating or sharing the key does not authorize an Orba invocation.
4. Store the key in a private file readable by the Orba web process, with an absolute path, no symlink, and no group or public access. Keep it out of chat, source control, and customer environment variables.
5. Add this object under `langdockSpecialist` in the existing private MCP Hub configuration. Keep `ORBA_LANGDOCK_SPECIALIST_ENABLED` unset on production. For a separate approved discovery environment, set it to `true` with the mode below.

```json
{
  "owner": {"tenantId": "<verified owner tenant ID>", "userId": "<verified owner user ID>"},
  "agentId": "<published Langdock agent ID>",
  "agentName": "<exact published Langdock agent name>",
  "discoveryTransport": "mcp",
  "keyFile": "/run/secrets/orba-langdock-specialist",
  "mode": "discovery",
  "dailyTaskLimit": 1,
  "monthlyBudgetEuroCents": 0,
  "reservationEuroCents": 30
}
```

The adapter fixes the remote endpoint at `https://api.langdock.com/mcp`, the credential header to Bearer, and the invocation operation to `ask_agent`. Discovery mode cannot invoke. The supplied path and scope are resolved only after enabling the feature. The workspace key should be scoped by provider-side sharing since Agent API scope can be broader than a single tool.

## Spending controls and estimates

The Orba adapter reserves the configured amount before each invocation, enforces a per-tenant UTC-day attempt limit and UTC-month reservation limit, and logs dispatch and outcome with a trace ID. Failed or ambiguous calls retain the reservation. The reservation is a conservative local control and must be reconciled with Langdock usage exports. Langdock's documented workspace spend cap, per-agent budget, API request and token limits, and mid-run spend checks cover upstream spend. Set the provider caps before enabling a paid pilot.

At Langdock's published December 5 rates, one specialist task with 8,000 total input tokens and 3,000 output tokens is approximately €0.047 on Sonnet 5.5 or €0.094 on Opus 5.5. With 30,000 input and 8,000 output, the estimates are €0.142 and €0.285. These scenarios include repeated context in the totals, exclude Orba build and media costs, and are estimates before negotiated terms or taxes. Exact cost requires a model selection and provider usage evidence. Langdock's published default workspace-key cap is €100 per month, subject to workspace configuration.

## Owner-only acceptance after authorization

1. Verify the restricted specialist's permissions and key sharing. Confirm unauthenticated and second-tenant requests cannot reach either discovery or invocation. Confirm discovery identifies the fixed specialist and confirms the expected MCP tool.
2. With written authorization and a provider spend cap, set the pilot to invocation mode with a one-task daily limit. Send a synthetic website brief in owner Chat. Verify the fixed agent ID, returned design guidance, Orba trace and actual provider charge.
3. Let Orba use its authorized tools to build, validate and publish the result. Verify the authenticated Live Preview and download. Check budget exhaustion without a second billable call.
4. Test provider outage and timeout with a stub. Verify Orba records an unverified outcome, retains the reservation and offers the native workflow. Defer public visibility and automatic delegation until applicable usage rights and isolation checks pass.

## Official sources

- [Langdock Agent MCP Server](https://docs.langdock.com/en/using-langdock/guides/integrations/mcp/langdock-agent-mcp-server)
- [Sharing with API keys](https://docs.langdock.com/en/developer/agents-api/agent-api-guide)
- [Agent-run limits and spend](https://docs.langdock.com/en/developer/model-gateway/limits-and-usage#agent-runs)
- [Langdock model prices](https://langdock.com/models)
- [Agent API metadata lookup](https://docs.langdock.com/en/developer/agents-api/agent-get)

## Agent API alternative

Set discoveryTransport to agent-api explicitly in discovery mode to verify a configured
ID using GET /agent/v1/get. The documented hosted request uses a Bearer workspace
key and agentId. Langdock determines the workspace from the key. The separate
GET /agent/v1/list endpoint lists agents shared with the key and accepts the
Read Agents or Agent API scope. There is no automatic fallback.

If MCP later proves insufficient, the documented invocation uses POST
/agent/v1/chat/completions with the same Bearer authentication, the existing
agentId, and Vercel AI SDK style messages. This endpoint runs the configured
agent, including its instructions. Invocation over the Agent API requires a
separate implementation and spending authorization.
