# Existing MoneyPrinterTurbo evaluation - installation verified, one controlled run executed

## Decision and evidence boundary

Orba must serve paying customers without a separate commercial generation-framework license fee. WanGP is withdrawn as the intended commercial backend under its reviewed restrictive license. Existing MoneyPrinterTurbo is the priority; no alternative framework is selected here.

**Installed environment verified 2026-10-29 (read-only, via the development gateway shell as `orba-ai`).** Installation: `/home/orba-ai/moneyprinterturbo`, git `6992380c5e82f07f3e1fc46b90927b6f1c655407` = tag `v1.3.9`, remote `harry0703/MoneyPrinterTurbo`, LICENSE header MIT. API configured to bind `127.0.0.1:8080` (`/docs`), router prefix `/api/v1`; WebUI launcher defaults to `127.0.0.1:8501`. **Neither the API nor the WebUI was running** (connection refused on both ports; no process, no systemd unit; `streamlit.log` shows the last WebUI session ended 2026-10-27 16:36 UTC). They were deliberately not started: starting a stopped server is a service change outside the read-only mandate. `app.api_key` is empty, so the API runs unauthenticated when up (loopback only). Effective config: `video_source = "local"`, no stock keys, `llm_provider = moonshot` with no key, `tts_server = azure-tts-v1` (Edge), `subtitle_provider = edge`, Redis off. **Automatic publishing is disabled**: `upload_post_enabled = false`, `upload_post_auto_upload = false`, empty Upload-Post key/username, and the installed `app/services/task.py` only cross-posts when `is_configured()` and `auto_upload` are both true. Full details and hashes: `assessment.json`. Do not change the bridge to obtain access or bypass its boundaries.

Public upstream reference ONLY: `harry0703/MoneyPrinterTurbo@04f16047fc13e3d8911694ed80373b65050738e2`, declared package version 1.3.9. The installed version is v1.3.9 at commit `6992380c` (newer than this reference); the routes and task-state constants below were re-checked against the installed source and match. `reference-manifest.json` binds the inspected public files to hashes/URLs. `inspect_existing.py` reads a supplied installation directory without importing/executing MPT, modifying configuration, installing dependencies or submitting jobs; its tests use fixture folders only.

## What the inspected source supports (not live feature claims)

- Custom or LLM-written scripts, stock/local video and image material, narration, subtitles, background music, composition and export; multiple aspect ratios and batch outputs.
- Optional external AI video/image and TTS providers. Framework support does not establish configured credentials, provider availability, output quality, zero usage cost or commercial model rights.
- POST `/api/v1/videos` creates a provider task; GET `/api/v1/tasks/{task_id}` reads status. Inspected states: 4 processing, 1 complete, -1 failed.
- Configured authentication uses `x-api-key`. An empty API key permits unauthenticated mode. This global key/state API is not an Orba tenant boundary.
- Memory state is the default; Redis is optional. Installed persistence and restart behavior are unknown. A generated provider ID is not a client idempotency key.
- DELETE `/api/v1/tasks/{task_id}` deletes completed task files/state and refuses busy tasks; it is NOT a verified cancellation API.
- **Global auto-publishing is a separate hazard:** the video pipeline may schedule Upload-Post publishing after rendering if configured. The inspected VideoParams does not expose a proven per-request publishing-off switch. Confirm effective auto-upload is disabled before any test POST; do not assume an ignored `auto_publish=false` field prevents posting.

Sources: pinned `app/controllers/v1/video.py`, `app/controllers/base.py`, `app/models/const.py`, `app/models/schema.py`, `app/services/state.py`, `app/services/task.py`, and `config.example.toml`.

## Commercial licensing and cost audit (engineering review, not legal sign-off)

| Layer | Finding | Required decision/evidence |
|---|---|---|
| MPT core | Pinned upstream LICENSE is MIT, permitting commercial use/sale with copyright/permission notice retention; no separate framework license fee in that license | Confirm actual installed/fork license and retain notices. https://raw.githubusercontent.com/harry0703/MoneyPrinterTurbo/04f16047fc13e3d8911694ed80373b65050738e2/LICENSE |
| Python runtime | 118 declared runtime dependency entries from the upstream lock were checked against package license metadata; NOT an installed SBOM | Compare the real environment. Review full license texts, optional/enterprise portions and distributed binaries, not metadata alone |
| Special SDK terms | edge-tts metadata is LGPLv3; Azure Speech SDK metadata identifies a proprietary license | Library license does not grant service/voice rights or establish SDK charges. Review enabled components and actual contracts |
| Edge/Read Aloud | Free/no-key availability is not documented proof of commercial redistribution permission for Orba | Not commercially cleared. Microsoft Q&A is non-binding; obtain authoritative service rights or use an already configured licensed narration path |
| LLM, TTS, AI video providers | Cloud API use may be metered; local model/voice rights are separate | Record configured provider/model/account terms and budget. A framework fee of zero is not total operating cost zero |
| Pexels | Commercial use subject to content/API restrictions; standalone redistribution, competing stock service and bulk collection restrictions; API credit requirements differ from general content license | Preserve source/author/license proof, required credit and rate controls. Do not resell raw stock or assume third-party releases. https://help.pexels.com/hc/en-us/articles/900005880463-What-are-the-Terms-and-Conditions and https://www.pexels.com/api/documentation/ |
| Pixabay | Free use/modification subject to no standalone distribution, trademark and third-party rights restrictions; API requires caching and forbids systematic mass downloads | Review intended automated workflow and API terms; retain per-asset provenance. https://pixabay.com/service/license-summary/ and https://pixabay.com/api/docs/ |
| Bundled music | Public README says default music came from YouTube and asks removal on infringement. Source tree contains 29 MP3s without per-track rights evidence in the inspected asset listing | Disable background music for the first test. Do not commercially clear these tracks from the repo MIT file |
| Fonts | Public tree contains 9 fonts, including Microsoft YaHei and STHeiti filenames, with no license sidecar in that inspected directory | Verify actual font provenance/server rights. Windows font caption output permission is not permission to copy font binaries to another server. Use an already available rights-cleared font. https://learn.microsoft.com/en-us/typography/fonts/font-faq |
| FFmpeg/PyAV/imageio binaries | Wrapper metadata does not establish actual FFmpeg build licensing. GPL/LGPL obligations depend on build; codec patent questions are separate | Capture the installed binary version/build flags/license and deployment/distribution scope. https://ffmpeg.org/legal.html |
| User assets and voices | Ownership, consent, trademark/personality and model/provider rights remain separate | Only approved input assets; no impersonation or unverified voice cloning |

The 118-entry license inventory and 38-entry bundled-asset reference are evidence aids, not blanket commercial clearance. No installed dependency/font/music file was replaced or reinstalled.

## Controlled end-to-end test (executed 2026-10-29, CLI path)

The single authorized run was executed through `venv/bin/python cli.py`, which drives the same shared pipeline (`app/services/task.py::_run_pipeline`) as the API and WebUI, without starting a server, editing `config.toml`, installing anything, or touching the bridge. Because the HTTP server stayed down, **`POST /api/v1/videos` and task polling remain unvalidated live**; the proposed one-POST protocol below still applies to that path.

Run record (task `13481cab-f52c-404d-994e-428b442cc76e`): script supplied directly (no LLM call; `--video-terms` given explicitly), three local clips from `/home/orba-ai/mpt_clips`, 9:16, sequential concat, 3 s clip length, Edge voice `en-AU-NatashaNeural-Female`, subtitles on (bottom, size 60, `MicrosoftYaHeiBold.ttc`), BGM off, 4 threads. Timing: start 15:03:40 UTC, TTS 4 s, subtitles <1 s, clip combine 13 s, final mux 15 s, finished 15:04:13 UTC (~33 s wall). Output `final-1.mp4`: 4,105,390 bytes, H.264 1080x1920 30 fps + AAC stereo, 11.40 s, SHA-256 `a462b3df...d9f412`; narration `audio.mp3` 11.40 s; `subtitle.srt` 4 cues 0.1-10.4 s. No errors; one warning (clips shorter than narration, pipeline looped them). No upload/publish activity in the log; no leftover processes; 8080/8501 still closed afterwards. CPU-only; memory peak unmeasured (gateway shell hides `/proc/meminfo`); GPU not involved.

**Rights status of this run: verification-only, not commercial.** The clips are 576x576 files created by a prior operator on 2026-10-27 whose container comment carries a TikTok video-ID pattern (prior task "Marlon Upper Class TikTok Edit"); Edge/Read Aloud narration and the bundled Microsoft font remain uncleared per the audit above. The output must not be shipped, published, or shown as customer-grade material.

Still required before any further submission: a rights-cleared footage/narration/font set, the live API path (one POST, exact payload hash, persisted provider task ID, poll only the owned receipt, no retry after uncertain transport, a polling deadline is not cancellation), authorized retrieval plus wrong-user denial through Orba, and CPU/RSS/disk peak measurement from a scope that exposes them. Do not change global MPT settings as a convenience workaround. Mark any unavailable metric as unmeasured, never zero.

## Orba integration and remaining gaps

New code supplies a read-only MPT reference-protocol reader and real SQLite receipt reconciliation. It uses only GET, bounds responses/timeouts, does not follow redirects or expose credentials, rejects foreign task/artifact references, and never treats provider completion as verified artifact delivery. Fixture-backed tests are NOT live MPT validation.

The Projects UI/API now reads owned durable Tasks, Executions, Artifacts and Approvals, preserves uncertain/cancel-pending states and links verified owned artifacts. Browser refresh does not start or retry jobs. Actual MPT submission, provider-specific live reconciliation, bounded video/audio/subtitle download, ingest/verification/provenance and cancellation remain to be validated against the existing installation before a normal-UI video creation control is enabled.

MPT can compose narrated stock/local-footage explainers and animated-image videos. Its own composition pipeline is not proof of native free text-to-video, precise identity-preserving image-to-video, lip synchronization or cinematic motion control; external AI adapters may provide some of those with their own costs/terms. Check installed features and document the specific missing capability before proposing another framework.

## Adapter and rights-cleared path (2026-10-29, later the same day)

- `services/agent-runtime/src/durable/moneyPrinterProvider.ts` implements the live adapter
  against the **installed** contract (see `assessment.json` -> `orba_adapter`). 11 tests run it
  against an in-process fake of that contract: one-POST submission, durable receipt before polling,
  restart-safe reconcile, exact-identity recovery for uncertain submissions, bounded/verified
  download, owner-only retrieval, policy binding checks before any network, rights-manifest gating.
  No live API call has been made; the API stays down.
- `rights/` holds the rights-cleared test path (synthetic footage + owned audio + OFL font) and
  the evidence of its executed CLI run (task `a3386063-d89e-4b27-afe5-ab24feab1f93`).
- `SERVICE-CHANGE-PROPOSAL.md` is the smallest reversible change to bring the API up, pending approval.

## Live API activation and controlled API test (2026-10-29 16:20-16:26 local)

Option 1 executed: `config.toml.bak` taken (identical hash), one line changed (`[app] api_key`),
`main.py` started as `orba-ai` under nohup on the pre-configured `127.0.0.1:8080`; `::1` and the
public IPv4 refuse connections; list/download return 401 without, with a wrong or with a duplicated
key and 200 with the key; the key is absent from server/test logs and durable data. WebUI stays down.

Controlled live test (`moneyPrinterLive.test.ts`, `MPT_LIVE=1`): intent `362682ce-...`, provider
task `058df1fb-8aad-45f4-b536-6a5afbb42c04`, one POST, receipt persisted, store closed/reopened,
3 polls, `final-1.mp4` 1080x1920 7.03 s 2,962,422 bytes SHA-256 `620b3c80...` identical on
download, independent re-read and the server's own file; artifact `verified`, task `completed`,
wrong user denied. Inputs: owned synthetic footage, owned synthetic audio as custom BGM via
`/api/v1/musics`, built-in silent `no-voice` narration (no TTS), OFL `BeVietnamPro-Bold.ttf`.

## User-facing workflow (2026-10-29, after the live test)

Durable `videoWorkflow.ts` + web routes (`POST /api/projects/video`, approval decision, `sync`) +
Projects UI controls. The user supplies subject/script/aspect only; every provider input comes from
`RIGHTS.json`. Submission happens exactly once, on the owner's explicit approval, bound to the
stored request hash. Progress is owner-driven (`sync`, also used by the page's 5 s polling); there
is no background worker. Verified against the in-process fake installation (route test 2/2,
workflow test 5/5); **not** yet run through the web layer against the live loopback API. Process
supervision for the API is proposed, not executed: `SUPERVISION-PROPOSAL.md`.

## Orba Voice (Stage A, 2026-10-29)

Speech for dialogue now comes from a self-hosted, CPU-only provider ("Orba Voice": Voicebox MIT + Kokoro-82M Apache-2.0 presets, no cloning) that is wired into the same Projects workflow as video: `POST /api/projects/dialogue` -> owner approval -> single synthesis pass -> verified `dialogue.wav`. Voices are declared in the rights manifest (`voices[]`, generated by `rights/build_rights_manifest.py` from `ORBA_VOICE_PROFILES`). Licence/provenance record: `../orba-voice/LICENSES-AND-PROVENANCE.md`. Using Orba Voice as the *video* narration track is a follow-up; MPT clips remain silent + subtitled until then.

## Narrated video (2026-10-30): Orba Voice as the narration track

The installed MPT HTTP API cannot consume an uploaded narration file, so the narrated flow does not ask it to: MPT renders a **silent, subtitle-free, music-free bed** from cleared local footage (`voice_name: no-voice`, `subtitle_enabled: false`, `bgm_type: none`), Orba Voice renders the dialogue, and Orba composes the final MP4 locally with a fixed-argument ffmpeg process (`ORBA_FFMPEG_BIN`; the static 7.0.2 build inside the MPT venv is what the live host uses). Subtitles come from the exact dialogue timeline (SRT, libass, manifest OFL font copied to `<rightsRoot>/fonts/` by `rights/build_rights_manifest.py`); optional background music must be a manifest `narration[].audioFile` and is ducked to 0.15 and faded out. One project (`narrated-<uuid>`) = three tasks, two approvals (one per provider), one owner-driven sync that never resubmits and composes only once both inputs are verified and re-hashed. A failed compose leaves the execution failed and the project active (bounded to 3 attempts); it can never mark the project completed. Code: `services/agent-runtime/src/durable/narratedVideo{Provider,Workflow}.ts`; route `POST /api/projects/narrated`; live evidence in `assessment.json` (`narrated_video`).
