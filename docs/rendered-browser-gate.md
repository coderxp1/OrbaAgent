# Rendered browser review gate — design note (WS13 prototype)

Status: prototype on branch `feat/rendered-browser-gate`, ships dark
(`ORBA_RENDERED_REVIEW=1` enables it in the bridge review). Not
deployed. The implementation is
`apps/web/src/lib/project-rendered-review.ts`, wired into
`reviewBridgeProjectAfterRun` in
`apps/web/src/lib/bridge-project-review.ts`.

## Why

The publication pipeline gates deliverables statically:
`validateProjectReferences`, `validateProjectAnchors`,
`validateProjectMarkers`, `validateProjectForms`,
`validateProjectResponsiveStyles`, and (cycle 135)
`validateProjectFixedOverlayComposition`, all over the deliverable
closure inside `publishProjectSnapshot`. Static gates judge text.
Two stability-battery attempts were halted by defects that only
exist when the page is rendered — a menu overlay whose geometry
collapses inside a backdrop-filtered header (re-proofs #3 and #5,
backlog item 12; the slice-7 static gate models the compositions
it can prove from text and credits the neutralizations it can
prove, and builds keep finding the edge of what text can prove),
and attempt 15 build 2's Munich dental site, whose fixed nav
collapses inside its sticky backdrop-filtered header in a shape
the static model did not refuse. A rendered check measures the
behavior itself instead of modelling it.

## What it does

Given the fetched snapshot, the review computes the deliverable
closure (`selectDeliverableFiles` — the exact files
`publishProjectSnapshot` would store), serves them from an
in-memory loopback HTTP server, and drives a headless Chromium
(Playwright, already a web-app dependency and launched the way
the agent runtime launches it) at two viewports: phone 390×844
and desktop 1440×900. Per viewport it measures:

- every same-origin `<img>` in the entry page: after a full
  scroll-through (instant scrolls — see "Lessons" below) and a
  wait for all images to settle, `complete && naturalWidth > 0`,
  judging the `currentSrc` the browser actually selected, so
  srcset candidates are judged as rendered (the cycle-133 defect
  class, measured rather than modelled);
- horizontal overflow at phone width (`scrollWidth − clientWidth`,
  1px tolerance);
- navigation: the menu control is identified by scored evidence
  (controls a nav or a link container, sits in the header, has a
  menu-ish label or `aria-expanded` — any single signal is not
  enough; the Munich artifact's services tabs carry
  `aria-controls` to their panels and an early version of this
  detection mistook one for the menu button). At phone width the
  page is first scrolled so the header is in its scrolled state
  (where the incident class lives), the control is activated with
  Playwright's real click (full actionability checks), and then
  **every presented item** in the navigation must be visible and
  hit-test-clickable, and activating an in-page anchor item must
  scroll its target to the top of the viewport. At desktop width
  the header navigation is judged as it stands, with the same
  anchor-scroll verification. Items the page itself does not
  present at that width (`hidden`, `aria-hidden`, or
  `display:none`/`visibility:hidden` on the item or an ancestor
  inside the nav) are responsive design and are excluded; items
  that are presented and painted but clipped or covered are the
  defect and are refused by name;
- uncaught page errors and console errors (resource errors whose
  source is outside the artifact are excluded — they are caused
  by the review's own network isolation, below);
- failed same-origin requests (4xx/5xx responses and request
  failures against the loopback server — i.e., files the site
  references that the deliverable does not successfully serve).

Findings become `ProjectProblem[]` with the entry page as `file`
and the offending reference named, worded as instructions the
repair loop can act on ("7 of 8 menu items are clipped or covered
and cannot be tapped (#praxis, #team, …)").

## Where it runs in the review flow

Inside `reviewBridgeProjectAfterRun`, in the publish path
(`publishFetched`), after the unchanged-version shortcut and
before `publishProjectSnapshot` commits:

1. The gate first re-runs the store's own static checks over the
   closure (sensitive-member guard, then the six validators, in
   the store's order). A static refusal surfaces from here with
   exactly the problems and class the store would have produced —
   the browser only ever renders a deliverable the store would
   accept statically. `publishProjectSnapshot` remains the
   backstop for every other publication path, unchanged.
2. The rendered review runs on the closure. Verdicts are cached
   per review by closure digest: the cycle-134 seal re-publishes
   byte-identical files, and identical bytes render identically.
3. Outcomes map onto the existing refusal machinery:
   - problems → `ProjectPublicationRefusalError` with the new
     refusal class `rendered-review` (category **T** — repairable;
     the delivery pipeline's corrective pass receives the problems
     verbatim, like any static refusal). The fetch-retry is
     skipped for this class: re-fetching and re-rendering the same
     bytes cannot change the verdict.
   - review could not run → refusal class `integrity` (category
     **I**), message naming the reason. **Fail closed, on the
     platform's honesty rule: a review that could not run must not
     silently pass.** It is equally not the agent's failure, so it
     is never dressed as a repairable content problem; category I
     keeps it out of the corrective loop and on the operator's
     surface, like other infrastructure failures.
   - pass → publication proceeds exactly as before.

The store-fallback path (`reviewBridgeArtifact`, which reviews an
already-published artifact's bytes from the archive) is unchanged:
those artifacts passed the publication gate when they were
published. Applying the rendered review there would need its
synchronous, database-local contract revisited; that is a landing
decision, not part of this prototype.

## Bounds

- Hard budget: 60s default for the whole rendered review
  (`RENDERED_REVIEW_DEFAULT_BUDGET_MS`), inside the review
  callers' ~120s signal (the cycle-132 settle wait may already
  have spent 75s of it — see "Landing" for the budget interaction
  this creates). Every driver operation receives a timeout
  derived from the remaining budget (page load ≤20s, menu
  interactions ≤6s), and each viewport collection is additionally
  raced against the deadline, so a wedged browser yields
  "unavailable", never a hung run. Budget exhaustion is
  "unavailable", never a partial pass.
- One browser per review, one context per viewport, both closed
  in a `finally`. The verdict cache bounds re-renders to one per
  distinct deliverable per review.
- Measured cost on this (slow, shared) development cell: ~15–25s
  per artifact for both viewports; on staging-class hardware the
  same checks ran in the guest's Playwright environment in a few
  seconds per viewport during manual QA. Budget accordingly: the
  60s default is sized for the staging host, not this cell (the
  fixture tests pass 180s for that reason).

## Isolation

- Files are served from memory on `127.0.0.1` with an ephemeral
  port; nothing is written to disk and the workspace is never
  touched.
- The browser context blocks service workers, and request routing
  aborts every request that is not to the loopback origin (or
  `data:`): a reviewed page can reach nothing outside its own
  files. No platform credentials are present in the page context;
  the review process holds no secrets beyond what the web tier
  already holds. External references (font CDNs, map links) are
  therefore not judged — only same-origin behavior is, which is
  precisely the artifact's own contract. (The published preview
  serves the same files under its signed prefix; external
  references behave there as they do anywhere on the web and are
  the static gates' existing concern, not this review's.)
- Chromium is launched headless with `--no-sandbox` inside the
  platform's own container, matching the agent runtime's browser
  tool; the page content is agent-authored either way and gains
  no new privileges from being rendered — it already executes in
  customers' browsers on the preview.

## Execution location: web tier vs worker guest

**Recommendation: web tier, as prototyped.** The review's inputs
(the fetched snapshot) and its verdict's consumer (the bridge
review and the store) are already in the web tier; the verdict
must be atomic with the publication decision, and the web tier
already depends on Playwright. The guest option (render through
the worker, like the visual review's captures) would add a
round trip and a second verdict channel for the same decision,
and the guest is single-flight: queueing a browser pass behind
agent commands couples review latency to build latency. The cost
is a Chromium in the web image (~150MB) and review CPU on the web
host — bounded by the budget and by one review per run. If web
host CPU becomes the constraint, the seam (`RenderedBrowserDriver`)
admits a remote driver later without touching the checks.

## Lessons measured on the real artifacts

Building this against the two battery artifacts corrected four
assumptions; all four are pinned in the module's comments:

1. **Animated scroll defeats lazy loading.** Both artifacts use
   `scroll-behavior: smooth`; a programmatic scroll-through
   restarts the animation at every step and no lazy image ever
   loads. All scrolls in the review are `behavior: "instant"`,
   and image measurement waits for every image to settle.
2. **A menu can "open" and still be unusable.** Munich's menu
   opens, its first item works, and the remaining seven are
   clipped inside the header. Judging "at least one usable item"
   passes it; the rule is every presented item usable.
3. **Programmatic rescue manufactures usability.** Scrolling a
   collapsed menu's container per item makes each item reachable
   in the harness and unreachable for a customer holding the
   phone. The per-item reveal is applied only when the container
   covers a real share of the viewport (a genuinely scrollable
   menu).
4. **aria-controls is not a menu.** Tab lists use it too. The
   menu control is identified by converging signals, and its
   target must be a nav or a link container.

## Regression fixtures (executed, real Chromium)

`project-rendered-review.fixtures.test.ts`, against the actual
battery artifacts (skipped when the artifacts or a launchable
Chromium are absent from the environment):

- Munich dental, attempt 15 build 2 Part A (`/tmp/a15b2a`):
  **fails** with exactly one problem — the phone menu problem
  above, naming the clipped items. Images all load; desktop
  navigation fully usable; no script or request failures. The
  rendered review isolates the defect the battery halted on.
- Costa Azul, attempt 15 build 1 Part A (the coordinator-inspected
  download): **passes** — all images load at both widths, 6/6 nav
  items usable at both widths, anchor clicks scroll, no errors.

In this development environment the launchable Chromium is the
Chrome-for-Testing build in the puppeteer cache
(`~/.cache/puppeteer/chrome/*/chrome-linux64/chrome`), driven
through Playwright's `executablePath`; the environment's
policy-locked meta-chromium refuses automation launches, and
Playwright's own browser download is blocked by the egress
policy. The driver accepts `ORBA_RENDERED_REVIEW_CHROMIUM_PATH`
for environments that provide their own build; the guest's
Playwright install at `/opt/pw` is the staging-side equivalent.

## Landing plan

1. Land dark (`ORBA_RENDERED_REVIEW` unset) with the coordinated
   landing; the code paths are inert without the flag or the deps
   seam.
2. Enable on staging for the next battery attempt with a staging
   Chromium provisioned in the web image (Playwright's bundled
   build or a pinned Chrome-for-Testing), and watch: verdict
   distribution, budget exhaustions (the settle-wait interaction
   may argue for raising the review signal or running the
   rendered pass before the settle wait on retries), and false
   refusals quoted in repair prompts.
3. Decide the default (on) only after a full battery attempt with
   zero false refusals attributable to the gate; keep the flag as
   the kill switch.
4. Follow-ups deliberately out of scope here: applying the review
   in `reviewBridgeArtifact`; judging sub-pages beyond the entry;
   form submission behavior (the static form gate covers binding;
   rendered submission is a separate check); screenshots as
   refusal evidence for the panel.

## Open decisions for the coordinator

- Budget interplay: with the settle wait at 75s and the rendered
  budget at 60s, a worst-case review can exceed the callers' 120s
  signal and end "unavailable" (fail closed, but a failed run).
  Options: shrink the settle wait when the rendered review is
  enabled, raise the signal for the delivery pipeline, or run the
  rendered review concurrently with the settle wait. Prototype
  takes no position; staging data should.
- Strictness: "every presented nav item usable" will refuse
  designs that tuck a low-priority link into a clipped corner of
  an otherwise working menu. That is the battery's own standard
  ("working navigation"), but paul should confirm it before the
  default flips on.
