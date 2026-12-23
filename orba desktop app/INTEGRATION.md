# Orba Desktop staging build

The supplied Electron UI now connects to the account, chat and artifact APIs from the backend at d91a117. The packaged application defaults to https://orbaagent.dev. For staging, set ORBA_DESKTOP_BACKEND to the HTTPS origin before launching the app. A loopback HTTP origin is supported for local integration tests. Each origin has its own persistent cookie partition.

## Build and validate

1. Install the root monorepo dependencies with pnpm install --frozen-lockfile.
2. In the desktop app directory, run npm ci. Run npm start for development and npm run build for the portable Windows x64 application under dist.
3. Run node --test desktop.integration.test.cjs from the desktop app directory on a machine with a graphical session. The test starts its own loopback backend. To test the packaged binary, set ORBA_TEST_PACKAGED=1 and ORBA_TEST_ELECTRON to the absolute path of dist/win-unpacked/orba.exe. Set ORBA_TEST_SCREENSHOT to a local PNG destination for visual evidence.
4. Sign in to an authorized staging account for provider acceptance. Inspect a streamed answer and tool result. Generate a small image, download it, sign out, and verify another account cannot retrieve it. Exercise video range playback, revoked sessions and large downloads against the same staging API. A customer session and a live GPU or authorized cloud job are needed for that acceptance.

## Behavior

Sign-in uses /api/auth/login. Session restoration uses /api/auth/me. The desktop main process holds the session and sends /api/chat a model selection of auto, conversation ID and turn history. The renderer receives text deltas, stream resets and structured media results from the existing orchestrator. Session cookies and provider credentials stay outside the local UI. The UI opens authenticated workspace windows for Projects, integrations and the existing file/media composer.

Successful media tool results with same-backend /api/artifacts/ URLs receive opaque preview handles. Preview and download requests use the account cookie partition, validate the response media type and reject redirects. Video range requests are forwarded. Downloads are streamed to a temporary file and renamed after completion. Signing out clears preview handles and closes the workspace windows.

## Limits and rollback

The local chat history is kept for the open conversation. Server-side Projects and media jobs provide durable records. Production customer login, live inference, worker restart with an active real generation, automatic desktop updates and release signing are separate acceptance items. This staging build retains the supplied Electron major version; upgrade and revalidate it before general distribution.

The integration lives on a separate branch. Keep the previous portable executable for desktop rollback. Closing the staging app and relaunching the prior executable rolls back the client. The integration does not require a backend migration. The deployed backend reference is preserved separately on codex/deployed-d91a117.
