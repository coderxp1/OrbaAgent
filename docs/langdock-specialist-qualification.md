# Langdock specialist qualification

## Live workspace audit

On December 6, 2026 the existing staging workspace key returned HTTP 200 for the complete agent inventory and each agent detail request. All six were enabled. The model column is the published configuration. No upstream inference was observed during this audit.

| Agent | Published ID | Configured model | Action records | Pinned connection references | Confirmations | Attached skills | Declared subagents |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| Elite Execution Agent | `bfda6b37-4f0a-4deb-86a8-c549c86fc09f` | `claude-opus-5-5@default` | 229 | 0 | 43 | 34 | None |
| Principal Engineer: AI Platform Builder | `2e292496-a974-45ff-8809-15ef31aeefa9` | `claude-opus-5-5@default` | 290 | 0 | 44 | 20 | Full-Stack Developer |
| Full-Stack Developer | `e1460e64-9782-410c-b827-4f655018f680` | `gpt-6-astra` | 261 | 0 | 36 | 10 | None |
| Visual Image Creator | `c1cf2b9e-cad7-4092-aef8-7dfd9110e719` | `auto` | 0 | 0 | 0 | 5 | None |
| Orba Video Studio | `d0c7c080-ca1e-4dbe-b51e-752431462aaa` | `claude-fable-5-1` | 8 | 7 | 0 | 0 | None |
| Orba Video Studio Status | `26870b8b-b90f-4ee8-8f07-de84205d899c` | `claude-fable-5-1` | 49 | 2 | 0 | 0 | None |

All records enable web search and image generation and disable canvas. Both video agents expose instructions to the key. The production brief describes autonomous video production. The status brief directs a read-only HeyGen session lookup. Four other agent records return empty instruction strings. The private integration inventory returns HTTP 200 and zero records. Action records omit names and input schemas. The reported native Langdock integration cannot be mapped to these records with the available key.

Unattended action execution, isolated file writes, build and test execution, recursive delegation boundaries and structured execution evidence are unverified for each agent. A pinned connection reference does not prove a successful action. The Principal Engineer record establishes a configured subagent link. Its ability to invoke that subagent remains untested. The visual agent's `auto` setting supplies no upstream model attribution. The video profiles are outside the website benchmark.

## Native integration surface

| Native action | Capability and qualification |
| --- | --- |
| Chat with agent | Invokes a configured agent through the Agent API. Compare provider evidence with the existing MCP `ask_agent` path before changing the transport. |
| List agents, Get agent | Enumerate agents shared to the key and return published metadata. Both verified against staging. |
| List models | Returns the Agent API model catalog and capability metadata. Verified with 41 catalog models. A catalog entry or configured model ID does not establish the model used in a run. |
| List skills, Get skill, Get skill file | List available skills, read their actual instructions and retrieve supported UTF-8 files. All three verified. |
| List integrations, List connections | Resolve an integration and inspect connections available to the service account. The public private-inventory endpoint returned zero; the native connection action was not executed. |
| Get action | Provides action-specific schema and identity through the native integration. Unverified for the agents' opaque action IDs. |
| Execute action | Executes a specific authorized integration action and can report result, error, logs, HTTP call records and elapsed time. The documented direct API execution route covers API integrations. Neither execution surface was invoked in this audit. |

Sources [Native Langdock action catalog](https://langdock.com/integrations/langdock), [Agent MCP](https://docs.langdock.com/en/using-langdock/guides/integrations/mcp/langdock-agent-mcp-server), [Workspace-key sharing](https://docs.langdock.com/en/developer/agents-api/agent-api-guide).

## Skills

The staging key listed skills, resolved 33 of Elite's 34 references, 19 of Principal Engineer's 20, all 10 of Full-Stack Developer's, and four of Visual Image Creator's five. The remaining lookups returned HTTP 404. Elite and Principal Engineer have resolved skills with integration references. Those references need the same permission audit as directly attached actions.

The attached `SKILL.md` files for Critique Design, frontend-ui-engineering, frontend-developer and design-taste-frontend returned HTTP 200 with content and a provider digest. No separate license file was present on those four records. Confirm license and provenance from the originating source before importing. Treat instructions as user-scoped guidance. Keep attached integration references and executable resources outside the initial import. Record provenance, version, digest and activation phase in Orba's existing skills registry and audit.

## Runtime and benchmark

The existing Langdock adapter is a fixed specialist route with an owner check, usage reservations and a durable submission marker. Its result contract is text. The project worker and installed-skill activation already enter through Orba Chat. Use the existing worker for file writes, builds, tests and artifact publication. The provider adapter should return bounded proposals and attributable evidence. The server must validate those proposals before using them.

Before unattended qualification, restrict effective specialist permissions to the approved benchmark operations. Cover direct actions, skills and provider-side subagents. In particular, prevent the native Langdock administration and agent-invocation actions from becoming indirect routes around Orba's limits. Run one disposable project per candidate and one for the coordinated run. IONOS owns the main conversation. The coordinator owns the delegation budget, bounded child concurrency, cancellation and persistent state. Provider completions after cancellation must be ineligible for publication. Ambiguous dispatches must be recoverable without automatic resubmission.

Use the same request in authenticated Orba Chat for the individual engineering and design runs and the coordinated run:

> Build a premium luxury fashion landing page for a sustainable clothing brand named Form & Fold. Create an editorial, high-end website comparable to a professionally designed $5,000 website. Use original AI-generated fashion photography, exceptional typography, sophisticated spacing, responsive layouts, subtle animations, functional navigation and a polished shopping experience. Build the actual website, inspect it, correct any visual or functional problems and deliver a working live preview.

For each run retain the Chat trace, agent ID, observed upstream model or explicit unavailable marker, tool and skill events, build and repair evidence, asset paths, time, usage, authenticated preview URL, and desktop, tablet and mobile captures. Validate navigation, responsive layout, shopping interactions and imagery in the browser. Record initial and repaired build IDs where repair occurs.

The existing staging web container reported the project worker and visual review disabled, with neither a worker owner nor a worker transport configured. Run the benchmark on a separate authenticated staging instance with its own project databases, upload volume, worker scope and preview credentials. Preserve the video staging service.

The qualification branch extends the existing delegated planner with a server-owned dispatch hook and a task journal using the encrypted Hub store. Its focused test exercises proposal reuse and quarantine after ambiguous execution. Qualified-agent binding and evidence need to enter through `apps/web/src/app/api/chat/route.ts` and `apps/web/src/lib/mcp-hub/runtime.ts`. Coordinate those changes with the Dev's `feat/langdock-video-status-wiring` branch. The missing dependencies are a project-enabled isolated instance and an effective provider-side action allowlist for each candidate, including actions reachable through skills and subagents.

## Form & Fold IONOS baseline

The private benchmark deployment uses the `orba-formfold-web` and
`orba-formfold-preview` services and a dedicated KVM guest on the existing
execution host. Its signing key, worker account, project database and upload
storage are separate. Signed commands confirmed that a file in one project
workspace was absent from another and that the sandbox could not see the signing
key. The staging owner received a signed preview and a ZIP whose digest matched
the publication record. Anonymous project delivery returned HTTP 401.

The exact prompt ran through authenticated Chat under conversation
`session_1796577450609`. Model Gateway reported IONOS upstream
`openai/gpt-oss-120b`. The initial trace
`trace_eb0de2d8-c491-44ea-8c34-cac5d9b0f43e` stopped after 12 iterations
without publication. It wrote site files and imported Inter and Playfair Display.
A continuation edited the existing project. Later validation initially failed
because the model selected unavailable `validate` and `npx` executables.
It switched to a supported static check and published build
`1f7832ea-f74a-455d-a617-299924175730`, artifact
`034fa499-d186-4b23-884c-b3b1d8951b44`.

The initial browser pass confirmed both fonts, three navigation targets,
and a working menu toggle. It measured 200 px of horizontal overflow on
tablet and mobile. It found no shopping controls and no successfully decoded
product images. The original photography and automated visual review
capabilities were unavailable on this deployment.

Browser findings were fed back through Chat. Orba edited the existing project,
validated and published build `d6e2073e-6093-464e-b833-3eb97b131780`,
artifact `8407587d-d526-4db3-9c71-17c889173595`. The first version was retained.
The repaired preview returned HTTP 200 at 1440, 768 and 390 px. All views
loaded both fonts, reported zero horizontal overflow, and displayed a bag
count of one after clicking Add to Bag. Tablet and mobile menus opened.
The hero still returned HTTP 404 and the three product images failed to decode.
The browser had no page-level JavaScript exceptions. Premium visual quality
and original photography failed acceptance.
The initial benchmark did not self-complete, and the visual repair was
operator-triggered. These results establish a live IONOS baseline only.

No specialist workload was dispatched, no Langdock skill was imported, and the
individual and coordinated Langdock benchmarks remain unrun. The work did not
modify the Dev's staging deployment.

Follow-up (branch `fix/website-asset-contract`): the image-reference cause of
the hero 404 and the undecodable product images is fixed by contract, not by
repairing this build. Generated images now live under `assets/`, references
are document-relative, publication is gated server-side on every local
HTML/CSS reference resolving to a snapshot file, and managed publication is
bound to the digest of the exact snapshot that passed server validation.
See `docs/managed-project-assets.md`. This build's files were never in the
repository and are not migrated; the fix applies to new publications.
