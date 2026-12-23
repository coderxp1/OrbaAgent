# Orba Browser Extension

Chrome/Edge MV3 extension for the Orba blueprint §2: side panel with the
platform's permission cards and activity, plus authorized-tab execution
for the user's own browser. Design: `~/workspace/orba-acceptance/blueprint-plan/EXTENSION-DESIGN.md`;
auth decision: `~/workspace/orba-acceptance/security/EXTENSION-AUTH-DECISION.md`
(A′ as modified by M1–M5).

**Status: slice 7.** Pairing is wired end to end on the client: the
service worker generates the device keypair (Ed25519, non-extractable,
IndexedDB), opens the OAuth finish tab, receives the one-time grant
code through the externally-connectable hand-off (polling fallback
included), redeems it with device-key proof-of-possession, and holds
the resulting device token in `chrome.storage.session` — the token
never reaches the side panel, which renders live state (pairing
status, device identity, permission cards, activity) fetched through
the worker. The server half (grant routes + `/api/device/*` family)
landed in slice 2, the command channel's client transport and
panel tab granting in slices 4–6, and reproducible store/unpacked
packaging in slice 7 (`npm run package`; see below). Not yet done:
any live end-to-end run, which needs the server slice deployed and
staging `ORBA_SESSION_SECRET` (owner item A).

## Layout

- `src/shared/command-protocol.ts` — the device command-channel
  protocol and replay-protection state machine (nonce / monotonic seq /
  epoch / expiry validation, duplicate-outcome cache). Pure, tested.
- `src/shared/permission-contract.ts` — types mirroring
  `GET /api/chat/permissions` and the proposed browser payload kind.
- `src/shared/panel-protocol.ts` — panel ↔ worker message types;
  responses are views with no credential material by construction.
- `src/background/` — MV3 service worker: `service-worker.ts` (thin
  chrome.* wiring), `worker-core.ts` (message handling),
  `pairing.ts` (pairing + token lifecycle + panel data, tested
  against a fake device-API transport), `device-key.ts` (keypair
  custody), `api-client.ts` (device-token client for `/api/device/*`),
  the default-deny authorized-tab registry (`tab-registry.ts`,
  tested), browser-API dialect isolation.
- `src/content/` — on-demand content script; `page-safety.ts` is the
  credential-field classifier (tested) that fill/extraction obey by
  construction.
- `src/sidepanel/` — live panel (`panel.ts`), the DOM-free
  presentation model (`panel-client.ts`, tested), framework-free
  permission-card renderer.
- `manifest.json` — MV3, minimal permissions (`sidePanel`, `tabs`,
  `scripting`, `storage`); site access is an OPTIONAL host permission
  requested per origin at approval time; the single static host
  permission is the first-party Orba origin (API access under decision
  A′). No `cookies`, `history`, `webRequest` or `debugger`.

## Develop

```sh
npm install     # dev tooling only (vitest, typescript, @types/chrome)
npm test        # vitest via the self-contained vitest.config.ts
npm run compile # tsc -> dist/ (+ panel html)
npm run package # clean build -> build/package/{unpacked/, orba-extension-<version>.zip, SHA256SUMS}
```

For "Load unpacked", select the folder containing `manifest.json`
(the app folder after `npm run compile`, or the packaged `unpacked/`
folder). Packaging is deterministic (two builds are byte-identical)
and fails rather than shipping dev/test files, source maps, fixtures,
credentials, or any endpoint other than the first-party API origin.

Tests are NOT part of the repo-root vitest include set; they run with
this folder's own config (see the comment in `vitest.config.ts`).

## Load unpacked (manual smoke)

1. `npm run compile`
2. Chrome/Edge → Extensions → Developer mode → Load unpacked → select
   this folder (manifest.json at the root points into `dist/`).
3. Open the side panel: it shows the real pairing state (unpaired
   until you pair). Pairing opens the Orba sign-in tab; on a live
   staging deployment with `ORBA_SESSION_SECRET` set, the panel
   connects and renders live permission cards and activity.
