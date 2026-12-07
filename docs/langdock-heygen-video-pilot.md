# Langdock and HeyGen owner pilot

Orba uses the existing company-managed Langdock MCP connection. The selected published agent can use the HeyGen connection configured inside Langdock, provided the workspace service account can use the action and its connection. The active Orba user authenticates to Orba. The transport does not require an Orba user to sign in to either provider.

## Readiness evidence

Staging MCP discovery reported protocol 2025-03-26 and advertised three tools. The observed ask_agent input requires agentId and prompt, accepts optional messageHistory, and advertises no output schema. There is no separate polling tool on that MCP endpoint. Agent metadata can describe actions and confirmation flags, but action IDs and configuration are insufficient to verify that the service account can submit or poll HeyGen. Verify the existing agent's actual connection and read-only status action in its Langdock configuration before the paid pilot.

The owner must explicitly select one of the existing specialists. Inspect its published permissions, integrations, connection sharing, indirect skills and subagents. Confirm it can reach only the intended test HeyGen account and the required video submission and status actions. Use synthetic input. Keep customer eligibility disabled for privileged profiles. If restriction requires a separate customer-facing profile later, review its scope and obtain approval before creating it.

## Execution and recovery

1. Authorize the Orba owner and project. Resolve the enabled pilot agent by a server-side configured ID. Reserve the approved spend and record a durable submission intent. Bind it to the owner, tenant, project, and request trace.
2. Submit one ask_agent call with a bounded synthetic brief. Treat its response as untrusted evidence. Validate the returned provider job ID and status. If the reply is ambiguous or the connection drops after dispatch, record unknown outcome and reconcile before any retry.
3. Prefer a provider-verifiable read-only status lookup mapped to the confirmed job ID. Use a signed provider callback only if the selected connection can supply one, and validate its signature and job binding. A repeat ask_agent turn can itself consume Langdock usage and can execute configured tools. It requires independent authorization and a restricted status path before it can be used for polling.
4. Reuse Orba's durable media job and finalization path once the provider contract is verified. Track submitted, running, completed, failed and unknown outcomes. Resume status checks after page reload or process restart. Keep provider job IDs server-side and tenant-scoped. Mark output completed only after verifying both the job outcome and the media artifact.
5. Fetch only a provider-approved artifact URL through the bounded HTTPS downloader. Validate the content type, bytes, file signature, dimensions, duration and audio before publishing a tenant-scoped artifact. Persist the MP4 while its provider URL is available. Use the existing player and authenticated download route. An unverified URL or prose response cannot publish a video.

## Pending owner acceptance

Use an existing authorized profile after its permissions and the linked HeyGen billing account have been confirmed. Run one job with a spending ceiling that covers the selected render mode, Langdock usage and any authorized status calls.

**Owner acceptance prompt**

Generate a professional 30-second vertical promotional video introducing Orba, an autonomous AI workspace for building software, creating content and automating tasks. Include professional narration, background music and cinematic visuals.

For the first approved dispatch, use the verified Studio submission action once,
with 9:16 framing and a 1080 × 1920 MP4. Obtain the HeyGen video ID from the
submission response. Confirm that the published agent can use the selected
connection through the workspace key and that its effective permissions and
provider-side limits constrain the approved render. Treat the local dispatch
reservation as an Orba admission control. The provider must enforce its own limit.

**Evidence**

- Correlate the Orba request, Langdock agent ID, provider job ID and terminal status.
- Check 1080 × 1920, 29–31 seconds, MP4 and an audible mix. Listen to the voice and music and inspect visible speech for lip synchronization.
- Verify the owner can play it in Chat and download identical bytes. Verify cross-tenant denial and that reloading Chat or restarting Orba does not resubmit.
- Record balance and usage before and after the call in both billing systems. Verify the failure and unknown-outcome cases locally without a paid request.

## Expected usage

For HeyGen remote MCP on a web-plan balance, the published 30-second Video Agent rate is 40 credits in Standard or 120 in Seedance. If the agent uses a pay-as-you-go API action instead, HeyGen's listed Prompt to Video rate gives about USD 2.91 for 30 seconds. Extra effects or other generation endpoints can have different rates. Existing balance, connection type and actual render mode need confirmation.

For a Langdock Opus 5.5 call at EUR 4.07 per million input tokens and EUR 20.33 per million output tokens, 8,000 input and 3,000 output tokens would cost approximately EUR 0.09. Retries and separate model-driven status checks add usage. These figures estimate one synthetic run and do not constitute authorization.

- [Langdock Agent MCP](https://docs.langdock.com/en/using-langdock/guides/integrations/mcp/langdock-agent-mcp-server)
- [Langdock service account sharing](https://docs.langdock.com/en/developer/agents-api/agent-api-guide)
- [Langdock model rates](https://langdock.com/models)
- [HeyGen MCP billing](https://www.heygen.com/model-context-protocol)
- [HeyGen web-plan credit rates](https://help.heygen.com/en/articles/15126059-how-to-use-credits-on-heygen)
- [HeyGen API pricing](https://help.heygen.com/en/articles/10060327-heygen-api-pricing-credits-explained)

## Elite Execution Agent preflight

The staged workspace key read the published agent record for bfda6b37-4f0a-4deb-86a8-c549c86fc09f. It is enabled and lists ten actions, nine without confirmation, and 34 skills. Its actions returned no connection IDs, and the key's integration inventory was empty. These responses verify agent visibility. The execution binding and HeyGen billing route need a Langdock admin to inspect the published agent's HeyGen connection, authentication mode, service-account sharing, video submission action and status action. No credential value is needed. Then verify the selected HeyGen workspace's current balance and cap in its billing UI.

After the owner enabled video actions in the Langdock editor, staging MCP
`find_agent` still resolved the exact Elite ID. The Agent API continued to expose
only the action ID, confirmation flag and empty connection ID for each listed
action. The private integration inventory returned HTTP 200 with zero entries,
and the billing-mode endpoint returned HTTP 403. The editor-confirmed Studio
and Cinematic Avatar actions therefore need a separate check of the published
connection and effective permissions. The Langdock MCP tool list has no
standalone status operation.

The owner confirmed that the editor now enables Get video and two submission
actions. Get video accepts the video ID and returns generation status and the
completed playback URL. Orba's recovery journal enforces at least 30 seconds
between status checks for a job, including after a restart. The owner reported
195,549 monthly HeyGen credits. Verify that the OAuth connection uses that
workspace and obtain the selected Studio mode's in-product charge before
requesting approval.

For a service-account qualification, use one Get video lookup on an existing
test video. If it must be routed through ask_agent, first constrain the agent
to the read-only action and obtain approval for any Langdock inference usage.
Use the action execution record to verify that HeyGen actually received the
lookup. Do not use the agent as a recurring status poll.

A paid pilot must confirm the selected render mode, render count, and provider-side spend ceiling. The published estimates above are planning figures. Repeating a submission with the same Orba trace is denied by the adapter's persistent submission record, including after a restart. Status checks require a separately verified read-only path.

For the downloaded MP4, run:

```text
node scripts/verify-langdock-video-pilot.mjs <downloaded.mp4> <published-sha256>
```

This checks container, dimensions, duration, audio-stream presence and digest. Listening and visual review are required for voiceover, background music, lip sync and playback quality.

## Read-only configuration evidence to capture

1. Open Agents in Langdock, select Elite Execution Agent, and open Edit. Confirm the
   published version in the editor. Under Integrations or Actions, expand HeyGen.
   Capture the action names, enabled state, confirmation switches and connection
   selector. Include the fields shown for submission and status, especially whether
   status takes a video ID. Capture Skills and subagents to identify indirect access.
2. In the same editor, open Share. Capture the named workspace API key entry and role.
   Then open Plugins and the HeyGen integration's configuration and Connections.
   Capture the remote server host and authentication method, plus the preselected
   connection or its workspace-key sharing. The agent share and connection share
   are separate. Hide credentials, headers, consent URLs and account details.
3. Identify the billing route from the connection. Remote HeyGen MCP authenticated
   by OAuth uses the HeyGen web-plan balance. An API-authenticated action needs
   verification against the linked API balance. Capture only the applicable
   credit balance, render mode and any provider-side limit.

If the integration has no verifiable status operation, the one-render pilot can
use operator reconciliation. Record the actual video ID in HeyGen, check the
same ID in HeyGen's dashboard, and pass the completed MP4 through the verified
artifact ingestion path. Never repeat ask_agent to check whether it finished.
Automatic progress and recovery require an authenticated read-only status source.

The synthetic reconciliation code uses the existing owner-scoped media journal and
Chat result format. It persists the provider video ID, rejects mismatched receipts,
and requires a verified retained MP4 before completion. Live Chat dispatch remains
disabled pending confirmation of the contract and explicit spending approval.

Provider status wiring now exists (branch `feat/langdock-video-status-wiring`):
`GET /api/media/jobs` reconciles running/interrupted Langdock jobs through
read-only status reads, under the existing recovery lease and the 30-second
minimum poll interval. A completed video's MP4 is downloaded through a bounded
public HTTPS fetch, verified (container, picture and audio streams, duration,
SHA-256), stored as a tenant artifact and retained in the owner's Projects
before the job completes. Provider failures surface with their provider code;
ambiguous replies leave the job open.

The status reads go through Langdock MCP `ask_agent` — the same transport as
the submission — but addressed to a SEPARATE, dedicated read-only status
agent, never to the Video Studio submission agent. The enforcement is
platform-level, not prompt wording: the status agent's Langdock toolset
contains only the HeyGen "Get video agent session" and "Get video" actions.
The create and upload actions do not exist in that agent's configuration, so
no status turn can create, resubmit, retry a submission, or upload an asset.
The brief the readers send asks for exactly one JSON status object; it is
the reply contract, not the guarantee. The agent's reply is treated as
untrusted evidence (single-JSON parse, identifier validation, provider
failures surfaced with their provider code) and anything ambiguous leaves
the job open.

The status agent is PINNED in code to the one approved agent, "Orba Video
Studio Status" (`26870b8b-b90f-4ee8-8f07-de84205d899c`). The server-side
environment variable `ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID` must name exactly
that pinned agent — it is a deployment confirmation, not a free choice. The
readers fail closed: if the variable is unset, names the Video Studio
submission agent (`d0c7c080-ca1e-4dbe-b51e-752431462aaa`), or names ANY other
agent, they throw `LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED` before any
MCP call is made and the durable job stays open. There is no fallback to the
submission agent. `checkLangdockVideoStatusAgent` (in
`langdock-video-preflight.ts`) verifies at preflight that the pinned agent is
discoverable and enabled through the workspace credential, following the
same discovery pattern as `checkLangdockVideoPilot`. The agent's published
toolset — only the HeyGen "Get video agent session" and "Get video" actions
enabled, the other 151 HeyGen tools disabled — was verified in the Langdock
UI on 2026-12-06. The Langdock API does not expose agent toolsets, so that
UI verification is a standing deployment gate: re-verify the toolset in the
editor whenever the status agent is edited or republished.
The only credential on this path is the pilot's existing Langdock key file
(`ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE`); HeyGen itself is reached exclusively
through the agents' OAuth-authenticated MCP connection inside Langdock, and
HeyGen MCP is not called from `apps/web` directly.

An earlier revision of this branch read status through a dedicated client
that called HeyGen MCP directly, authenticated with a HeyGen API key held in
a protected key file (`ORBA_HEYGEN_STATUS_KEY_FILE`). That client was
removed on the owner's correction: the HeyGen account is used exclusively
through MCP with OAuth authentication and its API key does not work, so no
HeyGen API key may be required anywhere in this design. Live use still
requires the Langdock key file and the configured read-only status agent on
the staging host, plus the owner's explicit approval; nothing was deployed
with this change.

## General availability (branch `feat/langdock-video-general-availability`)

The owner approved the acceptance video's quality on 2026-12-06. HeyGen —
reached only through Langdock, submission via the Video Studio agent and
status via the pinned read-only status agent — is Orba's video generation
provider. This section describes the generalized integration built on top of
the pilot. IONOS inference is untouched and remains the conversation path;
only the video path is described here. No GPU pipeline and no other provider
are involved, and Orba users never supply HeyGen credentials.

### Pilot modes (`ORBA_LANGDOCK_VIDEO_PILOT`)

- Unset / any other value: no Langdock video path in Chat; video requests get
  the existing no-provider refusal.
- `discovery`: the preflight check only (no render).
- `single-render`: the acceptance flow, unchanged. Only the configured
  private-workspace owner (`ORBA_PRIVATE_WORKSPACE_TENANT` /
  `ORBA_PRIVATE_WORKSPACE_USER`) submitting the byte-identical approved
  prompt dispatches, consuming the one-shot approval ID
  `orba-video-studio-acceptance-render` atomically before transmission.
- `general`: any authenticated user in an enabled tenant can submit a
  natural video request (see below).

### Delivery completeness

- **Background reconciliation.** A reconciler inside the web process
  (`startLangdockVideoReconciler`, started from `instrumentation.ts` when a
  video pilot mode is active) periodically scans the durable journal for
  open Langdock jobs across tenants and runs the same
  `reconcileLangdockVideoJob` used by the client poll path, under the same
  recovery lease and 30-second minimum provider interval, so the lease — not
  the caller — arbitrates and no job is reconciled twice concurrently. Jobs
  therefore complete even when no browser is open. Interval:
  `ORBA_LANGDOCK_VIDEO_RECONCILER_INTERVAL_MS` (default 60s, clamped
  5s–600s); `ORBA_LANGDOCK_VIDEO_RECONCILER=off` disables it. It never runs
  under tests.
- **Progress, honestly.** The status/session reply contract accepts an
  optional numeric `progress` (0–100). When the provider reports one, it is
  persisted on the job and exposed by `GET /api/media/jobs`. When the reply
  carries no progress, the API serializes `progress: null` and the state
  stays qualitative (queued/rendering). Orba never synthesizes, estimates,
  or interpolates a percentage.
- **Follow-up questions.** In Chat, a natural progress question ("where is
  my video?", "¿ya está mi video?") in a conversation that owns a Langdock
  job is answered deterministically from the journal — state, provider
  progress when recorded, and the artifact link once completed — after one
  best-effort reconciliation. The path is scoped to the job's owner and
  conversation, never swallows a creation request, and falls through to the
  normal chat path on any error.
- **Persistent history.** `GET /api/media/jobs?conversationId=<id>` returns
  the caller's jobs for that conversation with no time window, so a video
  completed hours or days earlier renders in its original turn on Web and
  Desktop alike. The chat client fetches this history on conversation load
  and folds finished jobs into their original turns (artifact rendering is
  the existing media card path). Acceptance evidence: the real acceptance
  job `mj_74d684b4-3a07-47bb-8498-532f852a76f7` (HeyGen video
  `ce53495d31f84c58bed03823e1c3df31`, 32.4963s, 8,824,287-byte artifact),
  which was recovered manually during acceptance, is covered by automated
  tests proving the history endpoint returns it for its original
  conversation (and 404s for other tenants/users) and that the client fold
  renders it in place with no manual step.

### Generalized requests (general mode)

A natural request is parsed into: prompt text, duration seconds (an explicit
duration is passed through as asked, including values above the 30s
orchestrator cap; the provider enforces its own limits), aspect ratio
(9:16 default, 16:9 for horizontal), narration on/off, background music
on/off, subtitles on/off (default: follows the narration choice; an explicit
mention wins), language when named (English/Spanish/German/French/Italian/
Portuguese/Dutch), and an optional reference image. The Video Studio brief
is built from these parameters in the same style as the fixed acceptance
brief: exactly one render, Video Agent Standard mode, the parameter lines,
and the `{session_id, video_id}` JSON reply contract.

Authorization and limits:

- Tenant enablement: `ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS` (comma-separated
  tenant IDs, or `*`). Unset enables nobody.
- Per-request approval: every submission creates its own approval record in
  the journal (tool call ID `orba-video-studio-general-<uuid>`), consumed by
  that submission only — the same atomic pattern as the one-shot acceptance
  approval, which is untouched.
- Duplicate prevention: an identical request (same normalized parameters,
  fingerprinted) from the same user in the same conversation is refused
  while one is in flight; if an identical request completed within the
  duplicate window (`ORBA_LANGDOCK_VIDEO_DUPLICATE_WINDOW_MS`, default
  10 minutes), the existing job's artifact link is returned instead of
  resubmitting.
- Daily limit: `ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT`, with optional
  per-tenant overrides in `ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS` (JSON
  map). **Unset means no Orba-side limit.** No numeric allowance is baked
  into the product; a deployment that wants a cap sets it explicitly.
  Provider-side limits (HeyGen plan/credits) always apply independently.

Reference images: when the user attached an image in the conversation, the
brief references its tenant artifact URL
(`<app>/api/artifacts/<tenant>/<bundle>/<path>`) and instructs the Video
Studio agent to upload it with HeyGen's asset upload action before creating
the video, and to return the provider error rather than create the video
without the image if the upload fails. Attachments that cannot be conveyed
(a non-image file, or an artifact reference that fails tenant validation)
fail visibly with a clear message; the image is never silently ignored.
**Limitation, stated honestly:** Orba artifact URLs are authenticated, so
the provider-side fetch of the reference URL may fail depending on how
HeyGen's uploader retrieves it; in that case the job fails visibly with the
provider error instead of rendering without the reference. This mechanism
needs a live staging verification with a real attachment before it can be
called proven.

### Usage and audit events

The journal keeps an append-only audit table (`media_job_events`) recording,
for every Langdock job: `submitted` (with the requested parameters and the
approval kind), `completed` (with the provider-measured duration and the
artifact byte size), and `failed` (with the provider error code). Every
event carries tenant, user, conversation, provider, provider session ID and
provider video ID, copied from the job row itself, plus its timestamp.
**These are usage facts only. No monetary cost is recorded or implied:
HeyGen does not return a per-render price through these tools, so Orba does
not invent one.** Plan-level credit balances remain a provider concern (see
"Expected usage" above for planning estimates, which are not audit data).

### Configuration summary

| Variable | Meaning |
| --- | --- |
| `ORBA_LANGDOCK_VIDEO_PILOT` | `discovery` / `single-render` / `general`; unset disables the Chat video path |
| `ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE` | Protected (0400) file holding the Langdock workspace key |
| `ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID` | Must equal the pinned status agent `26870b8b-b90f-4ee8-8f07-de84205d899c`; any other value fails closed |
| `ORBA_LANGDOCK_VIDEO_GENERAL_TENANTS` | Tenants enabled for general mode (comma list or `*`); unset = none |
| `ORBA_LANGDOCK_VIDEO_DAILY_LIMIT_PER_TENANT` | Optional per-tenant daily submission cap; unset = no Orba-side limit |
| `ORBA_LANGDOCK_VIDEO_TENANT_DAILY_LIMITS` | Optional JSON map of per-tenant cap overrides |
| `ORBA_LANGDOCK_VIDEO_DUPLICATE_WINDOW_MS` | Completed-duplicate reuse window (default 600000) |
| `ORBA_LANGDOCK_VIDEO_RECONCILER_INTERVAL_MS` | Background reconciler interval (default 60000, clamped 5000–600000) |
| `ORBA_LANGDOCK_VIDEO_RECONCILER` | `off` disables the background reconciler |
| `ORBA_PRIVATE_WORKSPACE_TENANT` / `ORBA_PRIVATE_WORKSPACE_USER` | Owner identity for `single-render` and `discovery` modes |

### Build provenance

The web image carries OCI labels `org.opencontainers.image.revision` and
`org.opencontainers.image.created` (plus source and title), fed by the
`ORBA_SOURCE_REVISION` / `ORBA_BUILD_CREATED` build args wired through both
compose files. Read the deployed revision from a running container with:

```text
docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' <container>
```

**Open provenance item:** the staging image currently running was built by
PATCHING the previous build directory, NOT as a clean build of `c7c02bc`.
Its provenance is therefore not established. This item is resolved only when
a clean clone build carrying the OCI revision label is deployed and the
running container's `org.opencontainers.image.revision` label matches the
intended commit.

### Pre-production gates

- **Commercial rights — UNCONFIRMED.** Commercial usage and redistribution
  rights for HeyGen-generated video on the current plan must be confirmed
  before public availability. This has not been confirmed and is not
  asserted anywhere in this document.
- **Status agent toolset.** Re-verify in the Langdock UI that the pinned
  status agent still enables only "Get video agent session" + "Get video"
  (see the pinning section above); the API cannot prove this.
- **Staging evidence still required before production:** a clean-clone
  labelled build deployed to staging with the container label matching its
  commit (closes the provenance item); a general-mode submission from an
  enabled non-owner tenant; a reference-image submission verified end to end
  (or its failure mode observed and accepted); background-reconciler
  completion of a job with no client connected; cross-tenant denial checks
  against the deployed stack; and provider balance/limit confirmation for
  the intended render mode. Production deployment requires the owner's
  separate approval.
