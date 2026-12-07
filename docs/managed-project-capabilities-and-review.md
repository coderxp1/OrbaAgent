# Managed project worker capabilities and review policy

This document states how managed website projects learn what the
execution worker can actually run, and how visual review results are
allowed to affect a run. It follows the asset contract in
`docs/managed-project-assets.md`.

## Worker capability discovery

The worker measures its own executable inventory — every executable file
in the directories the sandbox `PATH` resolves against (`/usr/bin`,
`/bin`), plus versions for a shortlist (node, npm, python3, git, …) —
and reports it through the signed worker protocol at
`POST /v1/project-capabilities`. Nothing about the inventory is assumed
or configured by hand.

- The web side requests the inventory over the same signed transports
  as commands (SSH relay operation `capabilities`, or private HTTPS),
  authenticates the signed result, and caches it per worker for the
  life of the web process. Failed lookups are not cached.
- A concise summary of the measured inventory is surfaced to the model
  in the managed run context and in the `project_run_command` tool
  description, so commands are planned from what the worker has.
- `project_run_command` checks the command's executable against the
  inventory before dispatching. An unavailable executable is rejected
  with a precise error listing the available alternatives; no dispatch
  is recorded and nothing runs. The worker enforces the same rule
  itself (exit code 127 with the same message) as a backstop.
- The check covers bare names and absolute paths inside the PATH
  directories. Workspace-relative executables (`./run.sh`) cannot be
  judged from the inventory and run unchecked; their results are the
  command's own.
- If the inventory cannot be obtained, the command is not run and the
  failure is visible. There is no fallback to guessing binaries — the
  Form & Fold run failed precisely because the model guessed `validate`
  and `npx`, which the guest does not have.

## Visual review: technical vs subjective findings

The review renderer records, per viewport width (1440/768/390), the
measured layout evidence plus three new technical lists: uncaught page
errors, console errors, and failed network requests (`requestfailed`
and HTTP ≥ 400). The delivered preview enforces the same CSP as the
renderer (`connect-src 'none'`, local origins only), so a request that
fails in review fails for visitors too. An image counts as working only
when it actually decoded (`complete` with `naturalWidth > 0`) after a
bounded settle wait.

`reviewProjectBuild` separates the result into:

- **Technical findings** — JavaScript page errors, console errors,
  failed requests, broken or undecodable images, and horizontal
  overflow. (Unresolved local references are already refused earlier,
  by validation and the publish gate.)
- **Subjective findings** — the IONOS vision criteria (composition,
  typography, spacing, hierarchy, photography, cropping, responsive
  layout, usability), plus the remaining measured heuristics (fonts,
  clipped headings, primary-action visibility, navigation, heading
  presence, verified photography).

Publication policy, as decided by the owner:

- Technical findings block: the review decision is `revise`, the
  artifact review is not certified, and the workflow reopens authoring
  inside the same run with the findings fed back as an itemized
  correction brief — at most **2 automatic revision rounds**, after
  which the run ends with the failures surfaced rather than demanding
  another correction.
- A subjective low score never blocks: with no technical findings the
  decision is `accepted` even when vision criteria fail, the published
  preview is delivered, and the criteria remain available as advisory
  findings.
- An incomplete review (the render or the vision call could not be
  verified) never blocks a technically working preview either; the
  artifact review is recorded as incomplete and delivery stands.

## Preview promotion

Publication and promotion are separate steps. Every published revision
is preserved — its snapshot archive and its review record stay stored
and inspectable for debugging, whatever its review outcome — but a
revision becomes the project's **current preview**, the version served
by default to the customer, only when both of these hold:

1. it passed the server-side publish validation (the gate in
   `publishProjectSnapshot`: every local HTML/CSS reference resolves,
   on the exact snapshot digest that was validated), and
2. its browser review is recorded as `reviewed`, which the review path
   issues only when the technical-findings list is empty.

The promotion is a durable marker (`worker_project_previews`), written
when a review is recorded as `reviewed`, and `projectDelivery` reports
it as `currentPreview`. If a newer revision fails technically, the
previously promoted revision remains the default preview and the
failure stays surfaced on the newer revision's own record (its
`reviewStatus` and retained evidence); the failing build is never the
default customer-facing preview. A revision earns the default only by
passing, never by being newest.

## Photography means generated photography

An image counts toward the photography requirement only with generation
provenance from the project's own image-generation path: the asset was
produced by that path, re-encoded to WebP there, and installed under
the assets contract as `assets/orba-image-<sha256>.webp` with a worker
receipt bound to the content digest. `verifiedGeneratedPhoto` checks
exactly that — canonical path, content digest equal to the name, and a
genuine WebP container. The rule is provenance, not content sniffing:
no attempt is made to judge whether a picture "looks like" a
placeholder. Consequences, all deliberate:

- Placeholder and stock-filler services are disqualified by host
  (`via.placeholder.com`, `placehold.co`, `placehold.it`,
  `placeholder.com`, `dummyimage.com`, `picsum.photos`,
  `loremflickr.com`, `lorempixel.com`, `placekitten.com`, `fakeimg.pl`,
  including subdomains), whether the image is referenced remotely or
  downloaded into the project — even when it decodes perfectly. When
  photography is required, the review names them as a finding.
- A locally served graphic without generation provenance never
  qualifies, including a text/placeholder graphic under an image
  filename (the recovered Form & Fold snapshot's `product1.jpg` was an
  SVG placeholder wearing a `.jpg` name) and a digest-named file that
  is not a WebP container.
- The legacy workspace-root image form resolves in the review renderer
  but carries no receipt, so it does not qualify either.
