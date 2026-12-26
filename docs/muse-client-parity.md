# Muse backend integration and client acceptance

## Current boundary

The backend factory createMuseRunGateway is available for injection into AgentOrchestrator. The offline test in services/orchestrator/src/museRun.test.ts drives the actual gateway, tool registry and filesystem, then checks the result on the next provider turn. The transport emits fixture frames. No live route is enabled.

## Shared route

Both the Web Workspace and Electron main process (orba desktop app/app/backend.js) use POST /api/chat. Preserve the existing origin-specific cookie sessions. Keep provider credentials and entitlement lookups in the backend. Do not accept client-supplied authorization, identity, preapproval or transport settings.

After authentication, resolve an explicitly enabled provider policy before the Langdock primary path. Keep the existing default for unaffected requests. For an authorized Muse request use the existing native path and inject one gateway per run with the authenticated tenant, user, owned conversation, server-generated run ID, approved model, entitlement check, server transport and the same cancellation signal as the orchestrator. Never retry a partially executed turn through another provider. Preserve tool selection, worker isolation, approval prompts, project state and private preview authorization.

The wire protocol still needs verified request and streaming examples for model selection, call fragments, continuation IDs, usage, errors, cancellation and retention. Bind the transport to the approved service only after confirming API entitlement. Verify that telemetry and requests omit credentials and unrelated customer data.

## Two independent acceptance runs

Run once from Web Chat and once from packaged Electron Chat with distinct empty private projects. Record client version, backend revision, redacted request and run IDs, provider receipt and timestamps. Do not count mocks or replayed events.

1. Ask Chat to build a two-page photography portfolio with a responsive navigation menu, a working gallery filter and a private preview. Do not publish it.
2. Correlate streamed text with tool call IDs and worker results. Verify file creation, any required permission decisions, build exit status and preview readiness. Capture a screenshot of progress and another of the functioning filter in each client.
3. Continue the conversation to rename the gallery and rebuild. Verify the same owned project and changed preview. Reopen after relaunch. Check that unauthenticated and second-account requests cannot read the preview, project files or run.
4. Cancel a separate build midstream. Confirm transport cancellation, no later tool dispatch and a terminal cancelled run. Check permission denial and entitlement revocation independently. Confirm the Electron renderer and Web client never receive provider credentials.

Require both evidence sets before acceptance. Keep release activation separate from these checks.
