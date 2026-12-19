# Rights-cleared test path for MoneyPrinterTurbo renders

Purpose: produce verification renders whose footage, narration and font are all owned or openly
licensed, so no uncleared material ever reaches an Orba artifact. Nothing here modifies the
installation (`/home/orba-ai/moneyprinterturbo`); only its bundled ffmpeg and its CLI are used.

## Files

| File | What it does |
| --- | --- |
| `make_rights_cleared_assets.sh` | Generates 3 synthetic 1080x1920 clips (ffmpeg lavfi `testsrc2`/`gradients`/`color`) and one owned synthetic audio track (sine, 11 s). Output dir default `/home/orba-ai/orba-phase2/mpt-rights` (outside both repos). |
| `build_rights_manifest.py` | Writes `RIGHTS.json` (`version: 1`) in the shape `parseRightsManifest` requires: SHA-256 per footage/narration file, and fonts accepted **only** when the installed font binary embeds "SIL Open Font License" in its OpenType name table (nameID 13/14). Lists what is explicitly *not* cleared. |
| `run_cli_test_render.sh` | Runs the installed `cli.py` with `--video-source local`, the manifest footage, `--custom-audio-file` (owned audio), `--font-name BeVietnamPro-Bold.ttf`, `--bgm-type none`, subtitles off. No HTTP API, no service start. |

## Verified clearance status (2026-10-29)

- Footage: synthetic, generated in-house -> owned.
- Narration: synthetic owned audio. It is **not speech**; it proves the audio->timing->mux path
  without an uncleared TTS. Edge (`azure-tts-v1`) voices are NOT cleared for customer output.
  A cleared voice requires either a licensed TTS contract (e.g. Azure Speech `azure-tts-v2`,
  which needs a key in `config.toml` = installation change, needs approval) or an owner-recorded
  narration file.
- Fonts: `BeVietnamPro-*.ttf` and `Charm-*.ttf` carry SIL OFL 1.1 in their name tables (verified
  from the installed files). `MicrosoftYaHei*.ttc`, `STHeiti*.ttc` and `UTM Kabel KT.ttf` are
  proprietary/unverified and are refused by the manifest.

## API path: owned audio as background track + built-in silent voice

The API cannot take an owned narration *file* (below), but it can take owned audio as background
music: `POST /api/v1/musics` stores it under a UUID in `storage/bgm` and `bgm_type: "custom"` +
`bgm_file` selects it. The built-in `voice_name: "no-voice"` makes the server generate a silent
narration placeholder locally with ffmpeg (no TTS, no third-party rights). `build_rights_manifest.py`
lists `no-voice` as a cleared voice for that reason. The adapter exposes this as
`backgroundAudioFile` (manifest audio entry, digest-checked before upload).

## Installed-contract limitation: owned narration is CLI-only

`app/services/task.py::resolve_custom_audio_file` resolves `custom_audio_file` strictly inside
the server-generated task directory unless `allow_server_file_input=True`, which only the local
CLI sets. Because the HTTP API generates `task_id` at submission, a client can never place an
owned narration file in the task directory beforehand. Consequently the Orba adapter
(`services/agent-runtime/src/durable/moneyPrinterProvider.ts`) refuses `narrationFile` on the API
path (`NARRATION_FILE_REQUIRES_CLI_PATH`) and accepts only a manifest-listed `voiceName` there.

## Evidence of the executed rights-cleared run

Task `a3386063-d89e-4b27-afe5-ab24feab1f93` (CLI path, 2026-10-29 15:46 local): finished in
~50 s wall; `final-1.mp4` 1080x1920 H.264 + AAC, 11.00 s, 3,427,461 bytes,
SHA-256 `8d0aed492a2a589e08b0480c56fb978e49a6fa4901f3792522c23d7815dbdbd3`.
Log shows `using custom audio file: .../orba-synthetic-narration.wav` and no TTS/upload lines.
The three `cli-material-*.mp4` files the CLI staged in `storage/local_videos` are byte-identical
to the manifest footage (`07ee5949...`, `fc5a6b7a...`, `8965ef54...`). API (8080) and WebUI (8501)
remained down. The installation's git tree stayed clean (`storage/` is gitignored).
