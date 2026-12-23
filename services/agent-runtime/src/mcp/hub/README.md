# Orba MCP Hub — implementation and operating boundary

This is an additive extension of the existing agent runtime, not a replacement for the stdio MCP provider or the server-to-Langdock bridge.

## Implemented surfaces

- `http.ts`: Streamable HTTP JSON-RPC initialization, negotiated protocol/session headers, paginated tool discovery, JSON/SSE results, bounded requests, exact HTTPS endpoint allowlists, public IPv4 DNS pinning, no redirects, no automatic tool retries.
- `store.ts`: separate SQLite database, AES-256-GCM authenticated encryption with record-specific associated data, private filesystem checks, tenant/audience/owner-bound credential references and response redaction. The encryption key is external to the database.
- `hub.ts`: personal and organizational connections; explicit user and agent grants; operator-reviewed tool fingerprints; live approval/grant checks; structured results; encrypted execution/audit records; unknown-outcome recovery; duplicate bound-call rejection; enable/disable/disconnect.
- `oauth.ts`: pre-registered OAuth authorization-code clients, PKCE S256, expiring single-use user/tenant-bound state, resource binding, optional confidential-client secret reference, refresh-token rotation and fail-closed uncertain refresh handling.
- `ToolRegistry.registerMcpHub`: approved, run-bound tools continue through the existing ToolRouter and permission engine.
- Web management: `/app/integrations/mcp`, `/api/integrations/mcp`, and `/api/integrations/mcp/callback`. Management routes authenticate using existing Orba identity and CSRF guards. There is deliberately no direct HTTP tool-invocation bypass.
- Web chat: trusted fixed agent ID `orba-web-chat`; the server-generated run ID binds wrappers. Neither request JSON nor model arguments can choose an agent identity or administrator role.

## Activation and credentials

The web integration is **disabled by default**. No production configuration was changed.

Activation requires `ORBA_MCP_HUB_ENABLED=true`, `ORBA_MCP_HUB_SINGLE_PROCESS=true`, and `ORBA_MCP_HUB_CONFIG_FILE` pointing to a private operator-owned JSON configuration. Use one process/worker per dedicated Hub database; an OS-backed SQLite exclusive lock rejects concurrent owners and is released on close/process exit. Do not point it at the Projects database.

Configuration fields:

- `version`: `1`.
- `databaseFile`: absolute path beneath a real, service-owned mode-0700 directory.
- `encryptionKeyFile`: service-owned mode-0600 regular file containing exactly 32 random raw bytes; provision securely, back up separately, never log it.
- `mcpEndpoints`: exact approved HTTPS MCP URLs; no query strings, embedded credentials or alternate ports.
- `oauthEndpoints`: exact separately approved authorization/token URLs.
- `oauth`: operator-registered `HubOAuthConfig` objects. Redirect URI must be the actual HTTPS callback address. Dynamic client registration and automatic authorization-server discovery are not implemented.
- `administrators`: explicit `{tenantId,userId}` pairs sourced from verified Orba identities.
- `apiKeys`: optional `{tenantId,reference,ownerId,users?,keyFile,header,audiences}` entries. The private key file is read only on the server; API-key material is not accepted through the UI or chat. Supported explicit header names: `Authorization`, `X-Api-Key`, `X-API-Key`.

A credential reference can cover multiple exact audiences only after confirming the provider supports the same credential at each endpoint. OAuth consent creates owner-scoped encrypted tokens under a reference. Creating a connection with another user's reference is denied, including within the same tenant, unless explicitly shared.

Never derive `HubPrincipal` or `HubAgentBinding` from untrusted JSON in another host integration. Server callers must resolve those identities themselves.

## Provider status

Official candidates:

- HeyGen: `https://mcp.heygen.com/mcp/v1/`
- HyperFrames: `https://mcp.heygen.com/mcp/hyperframes/`

Earlier unauthenticated initialization probes received HTTP 403 / Cloudflare 1010. These are not invalid-key results. No block bypass was attempted, and no hosted provider tools or authentication method have been assumed from REST API behavior. The secure location of the existing HeyGen key is still needed.

The opt-in live test uses the provider-documented free, unauthenticated DeepWiki endpoint, sends only the public repository name `OpenHands/OpenHands`, and approves only `read_wiki_structure`. Actual discovery returned `ask_wiki_question`, `read_wiki_contents`, and `read_wiki_structure`; invocation returned a successful structured MCP envelope. This is external connectivity evidence, not HeyGen acceptance.

## Test commands

```sh
pnpm exec vitest run services/agent-runtime/src/mcp/hub apps/web/src/app/api/integrations/mcp
ORBA_HUB_LIVE=1 pnpm exec vitest run services/agent-runtime/src/mcp/hub/live.test.ts
pnpm --filter @orbaagent/agent-runtime build
pnpm --filter @orbaagent/web typecheck
pnpm run typecheck:tests
```

API-key/OAuth tests use explicit fixtures, not live provider credentials. Tests cover ownership, tenant/agent separation, revocation, schema drift, confidential storage, wrong keys, state replay, refresh uncertainty, duplicate invocation, body bounds, CSRF guard retention, redacted errors, SSE fragmentation and SSRF restrictions. The broad suite had 840 passes, three browser-dependent failures and two skipped live tests. A direct Playwright launch confirmed its browser executable is absent in the development sandbox.

## Local HyperFrames acceptance lab

Installed separately on the GPU host without installing system packages or changing the bridge:

- `/opt/orba-hyperframes-lab`: verified Node 24.22.1, extracted Ubuntu dependency packages, provenance/checksums, setup and render scripts, original fixture.
- `/var/lib/orba-hyperframes-lab`: HyperFrames 0.8.223 (npm gitHead `2439b62acd88eb98148d63aedbc7ad54513c7e3b`), managed Chrome Headless Shell 152.0.7977.30, test project and output.
- FFmpeg/FFprobe 6.1.1-3ubuntu5 use a process-local library path; host packages and linker configuration were not altered.
- Temporary systemd setup/render units use DynamicUser, private devices, protected home/system, no capabilities, CPU/memory/task limits. Rendering additionally has a private network. Units completed and were collected; this is not a persistent production worker.
- Output: `/var/lib/orba-hyperframes-lab/output/orba-hub-smoke.mp4`, H.264, 640×360, 24 fps, four seconds, 96 frames, 53,889 bytes. SHA-256 `e8319949740a9d0348ec07e14aafdd202eb0bfbb3f44e042975d94f8cb3decd7`.
- Three sampled frames were reviewed by local Qwen3-VL. It identified the expected text and progression and reported no blank/clipped text. This was model-assisted, not human inspection. The first vision attempt exhausted its output budget; a no-thinking retry produced the inspection. No paid generation, cloud rendering or credentials were used.

The lab video is **not yet imported into Orba Projects** and is not evidence of end-to-end Hub-to-Projects video delivery. Never expose this lab launcher as an unrestricted agent shell tool.

## Remaining release gates

1. Provider-approved access to hosted HeyGen/HyperFrames and secure reuse of the existing credential where supported.
2. Live OAuth registration/consent/refresh acceptance and API-key acceptance for each provider that actually supports them.
3. Production key rotation/backup/recovery and audit retention exercises. Exclusive database ownership and cross-process lock rejection are tested; multi-worker shared-store operation is deliberately unsupported.
4. Production-stack browser acceptance remains required. The real React management component now passes functional Chromium acceptance with a fixture API; this is not deployed login/OAuth acceptance.
5. Bind actual provider job submission, observation and artifacts to existing Projects approvals and durable dispatch/reconciliation contracts. Paid and unknown-cost invocations currently fail closed even if a generic tool execution is pre-approved.
6. Remote session DELETE/revocation, IPv6-only providers, legacy HTTP+SSE, resource/prompt APIs, unsolicited server messages and dynamic OAuth registration are not currently supported. Disconnect removes the local connection's credential reference and approvals; shared vault material and remote grants are not globally revoked.
7. No production Hub service or configuration has been activated. The development bridge explicitly reports deployment disabled; GPU administrative access was used only for the separate renderer and OpenHands labs.

OpenHands remains a separate evaluation: REST/WebSocket Agent Server and SDK APIs, MCP/OAuth via FastMCP, provider-compatible LLM APIs, GitHub workflows, and per-conversation Docker are documented. Default shared workspace mounts are not tenant isolation; default host-gateway access and the same-origin editor/session-key risk require explicit controls. No host Docker socket, production workspace, or GPU access was granted to OpenHands. An isolated systemd PoC of Agent Server 1.59.0 now passes authentication and workspace shell checks (details below). Docker multi-tenant isolation and model-quality/context-size evaluation remain pending.

## Rollback

The pre-change source checkpoint is `/tmp/orba-mcp-hub-rollback-76vl5otl`; it includes a verified restore rehearsal and an additional original chat-route copy. It is temporary source protection, not a database or infrastructure backup. All twelve ownership-held working-copy files remained byte-identical during verification. Preserve newer concurrent work: do not blindly restore an entire checkout or reset unrelated files.

The lab uses only new application/state directories and transient units. No existing service needs to be restarted to disable it. Preserve outputs/provenance before removing the lab directories, and verify no lab process remains first. No installed host package needs removal because the Debian packages were only extracted into the lab sysroot.


## Resumed implementation: verified 2026-10-31

New work extends the pre-existing `2db3312` implementation; it does not replace it.

- Reproduced four validation failures, then fixed asynchronous schema acceptance, oversized schema acceptance, reserved direct-call arguments, and oversized arguments before dispatch.
- Snapshot arguments before asynchronous discovery to prevent caller mutation changing the dispatched request; restrict validation to own properties and require a synchronous true result.
- Clear AJV's discovery cache to avoid indefinitely retaining fresh remote schema objects.
- Drop failed discovery sessions; only a later explicit request reconnects. No automatic invocation replay.
- Six new regression tests. Focused Hub/web suite: **60 passed, one opt-in live test skipped**. The live test was also run separately and passed: actual DeepWiki tools `ask_wiki_question`, `read_wiki_contents`, `read_wiki_structure`; only `read_wiki_structure` invoked, against public `OpenHands/OpenHands`. Execution `499985a8-6739-486c-9c24-52f015b65b68` succeeded with one content block.
- Runtime build, web typecheck, and test typecheck passed.
- Installed Playwright Chromium **153.0.8010.12**, revision **1243**, in the development account's browser cache. Missing Ubuntu libraries were downloaded and extracted, NOT installed as host packages, under `/tmp/orba-browser-libs-T87o`. Package checksums are in `packages.sha256`; only the test process receives `LD_LIBRARY_PATH`.
- Full Vitest run with those libraries: **849 passed, two opt-in live tests skipped**, zero failures. Log: `/tmp/orba-suite-browser-vGa3.log`.
- `infra/experiments/mcp-hub/browser-smoke.cjs`: actual React component rendered in Chromium, fixture API, mobile viewport. Create/discover/fingerprint approval/grants/disable/enable/history/disconnect/non-admin controls passed without browser errors. This is functional component acceptance, not production-stack or visual styling acceptance.

Reproduce browser acceptance while the extracted libraries exist:

```sh
LD_LIBRARY_PATH=/tmp/orba-browser-libs-T87o/sysroot/usr/lib/x86_64-linux-gnu node infra/experiments/mcp-hub/browser-smoke.cjs
LD_LIBRARY_PATH=/tmp/orba-browser-libs-T87o/sysroot/usr/lib/x86_64-linux-gnu pnpm exec vitest run
```

### Separate OpenHands lab

GPU host only: `/opt/orba-openhands-lab` contains setup/probe/launcher/provenance; `/var/lib/orba-openhands-lab` contains a dedicated Python 3.12 venv, pinned package inventory and `acceptance.json`. Installed from PyPI: `openhands-agent-server`, `openhands-sdk`, `openhands-tools`, all **1.59.0**. No Docker daemon, production service, or GPU/model package was installed. The bootstrap pip wheel digest is recorded; host Python packages were not changed.

`/opt/orba-openhands-lab/run-probe.sh` runs a transient systemd service with DynamicUser, private network/devices/tmp, protected home/system/process visibility, no capabilities, no privilege escalation, bounded CPU/memory/tasks/runtime. No production workspace or credential is passed in. The service exits after acceptance; no persistent listener remains.

Actual Agent Server ASGI handlers were exercised through TestClient: missing and wrong session keys returned **401**, correct ephemeral session key returned **200**, and a shell command wrote/read `ORBA_OPENHANDS_ISOLATED_OK` inside the dedicated workspace. Tests asserted non-root execution, absent NVIDIA devices and Docker socket, blocked external TCP and unreachable host Ollama. No LLM calls occurred. This proves the isolated API/shell PoC, NOT an autonomous engineering task or multi-user Docker isolation.

Installed OpenAPI exposed 148 paths, including MCP testing/OAuth/status/callback/settings and Git changes/diff/commits. These paths were inventoried, not all invoked. Current upstream reference commits (not claimed as wheel build provenance): Agent Canvas `80ddd49ef4fe6a58c1f8d5f9e9a8a5b2069c7262`; SDK `98de8bf3aca7e59eedebd7a97c423986ea1c4c05`. The wheel build commit has not been established. Agent Canvas's documented shared-origin editor/session-key risk and native host-access model still rule out unrestricted production deployment.

### Infrastructure and remaining inputs

The HyperFrames lab MP4 still matches SHA-256 `e8319949740a9d0348ec07e14aafdd202eb0bfbb3f44e042975d94f8cb3decd7`; its prior local vision inspection was read, not presented as a new render or new visual review. It remains outside Projects.

GPU bridge tunnel and authenticated worker remained active with the same PIDs/start timestamps during this work. No bridge files, services, host packages, firewall, reverse proxy, or shared configuration were changed. Development gateway still reports production deployment disabled.

Still required: provider-approved hosted access; existing HeyGen credential file/secret-manager reference (never paste a key); registered OAuth client/callback metadata; an accessible Orba deployment target plus verified tenant/user administrator identity. Real provider job/result contracts are needed before implementing and accepting their Projects dispatch, reconciliation and playable-artifact path. Paid/unknown-cost calls remain denied. Local HyperFrames-to-Projects integration is also unfinished; this lab is not a substitute for it.

Current source rollback baseline is `/tmp/orba-hub-resume-wrm3ta5y`, verified before changes (20 files). The older checkpoint predates the Hub commit and must not be restored over current work. Temporary checkpoints are not production backup/recovery or key-rotation acceptance.
