# Managed project assets and publication gates

This document states the asset-reference contract for managed website
projects and the server-side gates that enforce it. It replaces the
arrangement that produced the Form & Fold preview failures (hero image
HTTP 404, product images failing to decode): generated images used to be
installed at the workspace root as `orba-image-<sha256>.webp` and
referenced by bare filename, while the published preview serves files
only under a signed prefix (`/api/project-preview/<project>/<version>/
<token>/...`), so those references could not resolve there — and the
visual-review checker demanded the root-absolute form, the one form that
never resolves in the preview.

## The contract

- Generated images are stored in the project under
  `assets/orba-image-<sha256>.webp`. The image tool returns that
  project-relative path.
- Every local reference in HTML and CSS is written **relative to the
  file that contains it**:
  - a page at the project root references `assets/orba-image-....webp`
    unchanged;
  - a page in a subfolder prefixes one `../` per folder level
    (`pages/about.html` → `../assets/orba-image-....webp`);
  - a stylesheet follows the same rule from its own location
    (`css/site.css` → `../assets/...`), matching standard CSS `url()`
    resolution.
- References never start with `/`. A root-absolute reference resolves to
  the origin root, outside the preview prefix, and always 404s there.

This is the only form that resolves at any page depth in both serving
environments: the published preview (project served under the token
prefix) and the visual-review renderer (workspace served at the server
root) both resolve document-relative references against the referencing
file's URL.

## Publication gates (server-side)

Validation is based on the actual deliverable, not on a model-chosen
command exiting 0:

- `project_validate` still runs the model's command and reports its
  result, but validation is only recorded after the server fetches the
  project snapshot for that dispatch and the deliverable check passes:
  every local reference in the snapshot's HTML (`img`/`script`/`link`/
  `source`) and CSS (`url()`) resolves to a file in the snapshot, and
  every HTML page is a complete document (doctype and `html` root
  element). External, protocol-relative, fragment and `data:` references
  are exempt. The digest of the exact snapshot that passed is recorded.
- `project_publish` re-fetches the snapshot and refuses if its digest
  differs from the validated digest ("Project files changed after
  validation"), then re-runs the deliverable check on those exact files.
  Any state-changing tool (file write, font import, image generation)
  clears the recorded validation, so an image generated after validation
  is published only after a fresh validation whose snapshot contains it.
- Independently of the managed tools, `publishProjectSnapshot` refuses
  any snapshot whose HTML/CSS references do not resolve, with an
  itemized error listing each offending reference. This covers every
  publication path (including the worker-projects delivery route) and
  cannot be bypassed by the model.

## Visual review

The review renderer records the resolved URL pathname of each rendered
generated photograph. The checker accepts the canonical resolved form
`/assets/orba-image-<sha256>.webp` and verifies the named file's content
digest against the snapshot. It also still accepts the legacy resolved
form `/orba-image-<sha256>.webp`: the review renderer serves the
workspace at its server root, where a pre-existing root-level image
referenced document-relatively from a root page does resolve. That
legacy acceptance is review-only — new images are never written to the
root, and root-absolute references remain refused at publication because
they cannot resolve in the preview.

## Scope

Existing published projects and artifacts are not migrated. The contract
applies to new validations and publications; previously published
versions remain served exactly as archived.
