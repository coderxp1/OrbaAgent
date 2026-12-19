# Langdock specialist execution

Status: implemented on `feat/langdock-specialist-execution`, unit-verified
with a mocked transport. No live Langdock call has been made through this
path; the items under "Unproven" below require a staged live test.

## What it is

The general execution path beside the byte-identical-prompt benchmark hook
(`apps/web/src/lib/mcp-hub/form-fold-specialist.ts`, unchanged). When
enabled, an Orba Chat project run can delegate construction to one of the
configured Langdock engineering agents and receive a structured delivery
that Orba applies itself:

- `project_specialist_build` (roles: elite, principal, fullstack — the
  Elite Execution Agent, Principal Engineer and Full-Stack Developer) and
  `project_specialist_photography` (role: visual — the Visual Image
  Creator, asset entries only).
- Agent IDs live in one config module
  (`apps/web/src/lib/mcp-hub/specialist-config.ts`), each overridable by an
  `ORBA_LANGDOCK_<ROLE>_AGENT_ID` environment variable.

## How a delivery flows

1. The execution service (`services/agent-runtime/src/mcp/hub/langdock-execution.ts`)
   authorizes the caller against the configured specialist owner, then
   reserves through the shared dispatch ledger (below) before any network
   call.
2. The agent-API client (`langdock-agent-api.ts`) posts to
   `https://api.langdock.com/agent/v1/chat/completions` over the repo's
   allowlisted, DNS-pinned public HTTPS transport, with the delivery JSON
   schema as the structured output contract. The workspace key is read only
   from the file named by `ORBA_LANGDOCK_API_KEY_FILE` (absolute path,
   no-follow open, owner-owned, mode exactly 0400, ≤ 4096 bytes — the video
   pilot's discipline) and never appears in logs or errors.
3. The reply is validated whole against the delivery contract
   (`langdock-delivery.ts`): `{summary, files[], assets[], notes}` with hard
   bounds on file count (24), per-file bytes (16 KiB, matching
   `project_write_file`), total bytes (256 KiB), and path safety (the
   managed tools' relative-path rule; no absolute paths, no `..`, no direct
   writes under `assets/`). Any violation rejects the delivery entirely.
4. Assets are installed before files are written: each `sourceUrl` is
   checked (https, public host, placeholder image services rejected),
   downloaded with redirect/size/time bounds, decoded and re-encoded by
   sharp, and transferred through the same signed worker asset import as
   Orba-generated photography, landing at `assets/orba-image-<sha256>.webp`
   with a digest-verified receipt (`installProjectImageBytes` in
   `apps/web/src/lib/project-image.ts`). File references of the form
   `assets/<asset name>` are rewritten to the installed path.
5. Files are written through the run's own `project_write_file` tool, so
   validation state, the server-side reference/HTML checks, snapshot-bound
   publish and browser review all apply to specialist work unchanged.
   If required photography cannot be installed, the tool reports
   "Photography undelivered" and fails; no placeholder is ever substituted.

## Authorization and spending controls

Reused, not re-implemented. `reserveLangdockDispatch`,
`settleLangdockDispatch` and `langdockSpecialistUsage` in
`langdock.ts` are the exact functions the MCP `ask_agent` specialist uses,
over the same hub-store namespaces and key shapes. Consequences:

- One atomic reservation (daily attempts + monthly budget + durable
  submission marker) precedes transmission on both transports.
- A repeated traceId is refused with `LANGDOCK_SPECIALIST_ALREADY_DISPATCHED`
  across both transports; the chat tools derive the traceId from the run and
  tool-call IDs, so a retried tool call cannot double-dispatch.
- Any ambiguous outcome (transport failure, contract violation, abort after
  dispatch) settles the audit record as `unverified` and is never
  resubmitted automatically.

## Gates

- `ORBA_LANGDOCK_SPECIALIST_EXECUTION=on` (deployment opt-in, off by
  default), plus the existing hub configuration with a `langdockSpecialist`
  section (owner pin and budget fields are shared with the MCP specialist).
- Tools are offered only inside a managed project run, never in read-only
  mode, and only to the configured owner (the service authorizes every
  call; the tool factory returns nothing for anyone else).

## Unproven without live calls

- The exact request/response envelope of the agent API (UIMessage shape,
  structured-output field, reply shape). The client accepts the documented
  object, an `output` field, an OpenAI-style message content, or a
  UIMessage text payload, and rejects everything else; which shape Langdock
  actually returns, and whether it honors the output schema, is unverified.
- Whether the configured agents return downloadable asset URLs at all, and
  whether the Visual Image Creator can produce photography this way.
- End-to-end behavior against the real worker (SSH asset import, snapshot
  fetch, visual review) with a specialist delivery.
- Asset downloads rely on hostname checks (https, public-looking host,
  placeholder denylist); unlike the MCP transport they do not pin resolved
  IPs, so DNS-rebinding hardening is a pre-production gate item.
