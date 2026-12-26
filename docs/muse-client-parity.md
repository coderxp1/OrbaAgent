# Muse backend integration and client acceptance

## Current boundary

Web and packaged Electron both submit to POST /api/chat. The route now injects createMuseRunGateway for explicitly selected runs. The production default is unchanged. No live pilot has been run.

## Isolated pilot only

Keep ORBA_MUSE_PILOT unset by default. After owner approval an isolated backend requires the literal true for both ORBA_MUSE_PILOT and ORBA_MUSE_API_APPROVED and exact ORBA_MUSE_TENANT, ORBA_MUSE_USER and ORBA_MUSE_CONVERSATION values. Select an existing saved conversation owned by the account. A functioning run journal, conversation store and provisioned private project worker are required for the full demonstration. IONOS-only deployments reject the pilot. Restart only the isolated test process between distinct client scopes. Remove the pilot switch to revert. No client flag or model ID grants access.

Use the backend account's private ~/.config/orbaagent/muse-api-key file (directory 0700, file 0600). Never place the credential in the repository, a frontend, a worker snapshot or a CLI session export. Verify the approved API project, geography, terms, spending limits and model access independently. The server approval switch records an operator decision and cannot establish Meta entitlement.

The transport targets Meta Responses with muse-spark-1.3, stateless history replay, a pseudonymous safety identifier, a 120-second per-request timeout and an 8192-token output ceiling. No automatic provider fallback is allowed. Only completed calls enter the native registry. This text-only pilot restricts project tools to native file operations, commands, validation and snapshot delivery. Do not select connected apps, media or premium review for this pilot. Keep the existing customer routes unchanged.

Electron uses the origin-specific authenticated session. The main process binds Stop to the active chat trace and sends the existing authenticated cancellation request. No separate provider or API credential exists in the renderer.

See [Responses](https://dev.meta.ai/docs/protocols/responses), [tool calling](https://dev.meta.ai/docs/tool-calling) and [terms](https://dev.meta.ai/legal/terms-of-service). Muse Code headless sessions are separate from this backend API. Never reuse their sign-in tokens.

## Two independent acceptance runs

Run once from Web Chat and once from packaged Electron Chat with distinct empty private projects. Record client version, backend revision, redacted request and run IDs, provider receipt and timestamps. Do not count mocks or replayed events.

1. Ask Chat to build a two-page photography portfolio with a responsive navigation menu, a working gallery filter and a private preview. Do not publish it.
2. Correlate streamed text with tool call IDs and worker results. Verify file creation, any required permission decisions, build exit status and preview readiness. Capture a screenshot of progress and another of the functioning filter in each client.
3. Continue the conversation to rename the gallery and rebuild. Verify the same owned project and changed preview. Reopen after relaunch. Check that unauthenticated and second-account requests cannot read the preview, project files or run.
4. Cancel a separate build midstream. Confirm transport cancellation, no later tool dispatch and a terminal cancelled run. Check permission denial and entitlement revocation independently. Confirm the Electron renderer and Web client never receive provider credentials.

Require both evidence sets before acceptance. Keep release activation separate from these checks.
