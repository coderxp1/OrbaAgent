# Durable media jobs and connection-independent recovery

**Status:** implemented 2026-11-02. Motivated by the production incident in
`Orba-Video-Chat-Failure-Diagnostic-2026-11-02`: the GPU produced the video,
but processing, delivery and retention were coupled to one `/api/chat` HTTP
stream that an iPhone closed after 60 s of silence, so the result was lost.

## Design

```
browser ──POST /api/chat──▶ route (stream)  ──▶ orchestrator ──▶ media tool ──▶ GPU worker
   ▲  (may disconnect)         │ publish()              │                         │
   │                           │ cancel() → clientGone  │ tool_call_start         │ ingest (raw bytes)
   │                           ▼                        ▼                         ▼
   │                      media_jobs journal  ◀── create / complete / fail ◀── /api/internal/media/ingest (linkDelivered)
   │                           ▲
   └──GET /api/media/jobs──────┘  (owner-scoped; reconciles delivered/interrupted jobs)
```

### 1. Durable job journal

`services/agent-runtime/src/durable/mediaJobStore.ts` (`@orbaagent/agent-runtime/durable-media-jobs`),
SQLite via `node:sqlite`, WAL mode, in its **own file**:

* `ORBA_MEDIA_JOBS_DB_FILE`, default `<dir of ORBA_PROJECT_DB_FILE>/orba-media-jobs.sqlite`
  (production: `/data/projects/orba-media-jobs.sqlite`, same persistent volume as Projects).
* Created on first open (`CREATE TABLE IF NOT EXISTS`); no change to the Projects schema.
* Without either env var the journal is disabled and `/api/chat` behaves as before.

Columns: job id, server trace id, client request id, tool call id, tenant, user, conversation,
agent run, execution session, tool, kind, provider, model, prompt, sanitized arguments
(inline image payloads are never journaled), status, recovery state, server instance,
worker job id, raw (ingested) artifact url/sha256/bytes/type, final artifact url/sha256/bytes/type,
verified/retained/finalized flags, Projects provenance (project, task, artifact record,
capture execution), sanitized tool result (for replay), error code/message, timestamps.

Status: `running → delivered → completed | failed | interrupted`.
`interrupted` is set when a store opens and finds `running` jobs owned by a different
`server_instance` (web restart). A later worker delivery moves such a job to `delivered`.

### 2. Processing independent of the connection (`apps/web/src/app/api/chat/route.ts`)

* The orchestrator loop runs in a detached `drain()`; the `ReadableStream` only publishes.
* `cancel()` (browser gone) sets `clientGone`, marks the trace `client_disconnected`
  in the journal and **does not** stop the loop. `publish()` becomes a no-op.
* `tool_call_start` for `media_image_generate` / `media_video_generate` creates the job
  **before** any provider submission. `tool_call_result` completes (artifact, sha256,
  verification, Projects provenance, worker job id, replayable result) or fails it.
* Projects retention (`persistVerifiedImageOutcome`) still runs in the same place, so a
  disconnected chat no longer skips it. Heartbeats, proxy timeouts, MCP bridge: unchanged.

### 3. Worker delivery linkage (`/api/internal/media/ingest`)

After the existing token/workspace/size/sniff/path checks, the ingested artifact is linked
to the oldest open job of the same tenant and media kind (the worker is single-slot and names
the bundle after its job id; the worker's `parameters.prompt` disambiguates). The job
becomes `delivered` with the server-computed sha256. This is what makes a result recoverable
when the web process that owned the request has died.

### 4. Recovery API — `GET /api/media/jobs?traceId=…|requestId=…|jobId=…`

`apps/web/src/app/api/media/jobs/route.ts`. Same `resolveRequestIdentity`/`authorize`
guard as the artifact routes, anonymous → 401, lookup restricted to the caller's tenant
**and** user; anything else (including another user of the same tenant) → 404.
Reading a `delivered` job whose owner is gone (other server instance) or stalled (> 5 min),
or an `interrupted` job that later received its delivery, runs **the same post-delivery
pipeline as a normally completed tool call** (`apps/web/src/lib/media-jobs/recovery.ts`):

1. verify the raw worker delivery against the ingest digest;
2. videos: `finalizeDeliveredVideo()` from
   `services/agent-runtime/src/tools/mediaVideoFinalize.ts` — the single implementation the
   `media_video_generate` tool itself uses: render plan derived from the journaled tool
   arguments (orientation, duration, fps, dimensions, silence), ambience/music/voice
   synthesis, duration and 9:16 synchronisation, optional logo, placement of the finalized
   file in the owner's tenant directory, post-delivery verification;
3. retention in the owner's Projects;
4. `completed` with the final artifact, `finalized:true`, provider and the worker-reported
   model. Only if the finalization infrastructure itself fails (e.g. ffmpeg) is the verified
   raw clip delivered with `finalized:false` and a `finalizeError` in the metadata.

Concurrent polls (several tabs, two web instances) are serialised through an atomic
recovery claim (`claimRecovery`, released on transient failure, stale after 10 min) so the
pipeline runs once per job. No provider submission ever happens on this path.
`route.test.ts` asserts that normal completion, client-disconnect recovery and
server-restart recovery yield equivalent finalized artifacts (same dimensions, duration, fps,
audio presence) on a real ffmpeg-rendered clip.

#### Provider / model metadata

Every job records `provider` at creation (`orba-media-worker`, defaulted by the store) and
`model` as soon as it is known: from the tool arguments at creation, from the worker's
ingest metadata when the delivery is linked, and from the tool result on completion.
Journals written by earlier builds are upgraded additively on open (`recovery_claimed_*`
columns, provider backfilled from the tool name); a historical `model` that was never
recorded stays `null` rather than being invented.

### 5. Frontend (`apps/web/src/components/useAgentChat.ts`, `mediaRecovery.ts`, `RecoveryBanner.tsx`)

* The server trace id is captured from the first SSE event; the client request id is sent
  as `trace.traceId` and journaled with the job as a fallback key.
* An abnormal end of an opened stream (network error, stream closed without `[DONE]`)
  switches the turn into **recovering**: amber banner, pending media card stays pending,
  polling every 5 s, 10 s after the first minute, 15 min budget, give-up after 90 s if the
  server registered no job. Session expiry stops polling.
* Recovered jobs are folded into the original assistant message (`toolCalls`/`toolResults`
  de-duplicated by tool call id) so the existing image/video cards render; the conversation
  is preserved. The marker `message.mediaRecovery` is persisted with the session, so a
  refreshed page resumes polling (`/app` restores the latest session when it owns a pending job).
* **Retry** first asks `/api/media/jobs` for the original request; a running or completed job
  is recovered, never re-submitted. Only a failed/absent job triggers a new generation,
  which now also re-sends the original attachments.

### 6. Uploaded image handling

`services/agent-runtime/src/tools/inlineArtifactImages.ts`, used by the orchestrator for
the **provider copy** of the messages: same-tenant `/api/artifacts/<tenant>/…` image parts
are read from disk (containment checked against the tenant directory, dot segments rejected,
20 MB cap) and inlined as `data:` URLs. Other tenants' or unreadable artifacts become
`[attached image unavailable]`. The original messages keep the artifact link, so the intent
router still passes `image_url` to `media_video_generate`, which reads the bytes server-side
as before. Artifact authentication is untouched; `resolveSourceImage` received the same
tenant-directory containment hardening.

## Tests

* `services/agent-runtime/src/durable/mediaJobStore.test.ts` — lifecycle, owner scoping,
  delivery linkage (tenant/kind/prompt), restart → interrupted → delivered, sanitization.
* `services/agent-runtime/src/tools/inlineArtifactImages.test.ts` — inline same tenant,
  never another tenant, traversal rejected.
* `apps/web/src/app/api/media/jobs/route.test.ts` — client disconnect during generation
  (worker completes afterwards, one submission, Projects retained, artifact 200/403/404,
  recovery API 401/404 guards), server restart + late worker delivery for a video (playable
  MP4 bytes served, Projects entry, idempotent), live delivery not pre-empted, cross-tenant
  delivery not linked, uploaded photo reaches the provider inline.
* `apps/web/src/components/mediaRecovery.test.ts` — poll cadence/backoff/budget, transient
  vs fatal errors, abort, folding without duplicates, refresh resume window.

## Operations

* **Deployment:** no migration step. The journal file is created on first use on the existing
  `/data/projects` volume. Optional `ORBA_MEDIA_JOBS_DB_FILE` override.
* **Rollback:** redeploy the previous web image (`COMMIT_SHA` before this change). The journal
  file is additive and ignored by older code; it can be deleted safely. Nothing in Projects,
  uploads, auth or the worker depends on it.
* **Inspection:** `sqlite3 /data/projects/orba-media-jobs.sqlite 'select job_id,status,recovery_state,tool_name,worker_job_id,artifact_url from media_jobs order by created_at desc limit 20'`
  (inside `orba-web`, or copy the file out; WAL side files included).
