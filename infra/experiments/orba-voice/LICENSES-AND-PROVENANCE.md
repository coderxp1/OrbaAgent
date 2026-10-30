# Orba Voice - Licences and Provenance (Stage A)

Status: 2026-10-29. Scope: the CPU-only Orba Voice installation under
`/home/orba-ai/orba-phase2/orba-voice/` and the two preset voices exposed to Orba users through
the rights manifest (`/home/orba-ai/orba-phase2/mpt-rights/RIGHTS.json`, `voices[]`).

This document is the attribution/provenance record referenced by every `voices[].rights` entry.
It must ship with (or be reachable from) any customer-facing deliverable that contains Orba Voice
audio.

## 1. What a user actually receives

A `dialogue.wav` is produced by Kokoro-82M preset voices only. No reference audio is uploaded,
no voice is cloned, and the provider refuses any speaker that is not listed in the rights manifest.
Each delivered dialogue carries a sidecar `dialogue.json` with the model, model revision, preset id,
profile id, licence and rights text of every voice used, plus per-line timings and SHA-256 digests.

## 2. Components and their licences

| Component | Version / revision | Licence | Role | Commercial use |
|---|---|---|---|---|
| Voicebox (jamiepine/voicebox) | git `8af7efe62fab8d33e2a5dfbedabaa45f68a5184f` (2026-10-07), unmodified source | MIT (`voicebox-src/LICENSE`, "Copyright (c) 2026 Voicebox Contributors") | HTTP server, profiles, generation history | Yes; keep the MIT notice |
| Kokoro-82M weights (`hexgrad/Kokoro-82M`) | HF revision `f3ff3571791e39611d31c381e3a41a3af07b4987`; `kokoro-v1_0.pth` sha256 `496dba118d1a58f5f3db2efc88dbdc216e0483fc89fe6e47ee1f2c53f18ad1e4`; `config.json` sha256 `5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f` | Apache-2.0 (model card) | TTS model | Yes; model card: "Kokoro has been deployed in numerous projects and commercial APIs" |
| Voicepack `am_michael` | sha256 `9a443b79a4b22489a5b0ab7c651a0bcd1a30bef675c28333f06971abbd47bd37` (matches upstream VOICES.md `9a443b79`) | Apache-2.0 (part of the model repo) | "Billionaire" voice (profile `8fc6461f-5f07-44a7-a4de-85348819f97c`) | Yes |
| Voicepack `bf_emma` | sha256 `d0a423deabf4a52b4f49318c51742c54e21bb89bbbe9a12141e7758ddb5da701` (matches upstream VOICES.md `d0a423de`) | Apache-2.0 (part of the model repo) | "Maid" voice (profile `6dcd9c78-052c-44e3-9213-bd25096ce2e5`) | Yes |
| `kokoro` (PyPI) | 0.9.4 | Apache-2.0 | inference pipeline | Yes |
| `misaki` (PyPI) | 0.9.4 | Apache-2.0 | G2P | Yes |
| `torch` (CPU wheel) | 2.15.0+cpu | BSD-3-Clause | runtime | Yes |
| `transformers`, `huggingface-hub` | 4.57.6 / 0.36.2 | Apache-2.0 | model loading | Yes |
| `spacy`, `en_core_web_sm` | 3.8.18 / 3.8.0 | MIT | tokenisation for misaki | Yes |
| `soundfile`, `numpy` | 0.14.0 / 1.26.4 | BSD | audio I/O | Yes |
| `phonemizer-fork` + bundled `espeak-ng` (`espeakng-loader`) | 3.3.2 / 0.2.4 | **GPL-3.0-or-later** | misaki's *fallback* G2P for out-of-vocabulary words | See section 4 |
| `pedalboard` | **removed from venv 2026-10-30** (was 0.9.20) | **GPL-3.0** | Voicebox audio effects | **No** - replaced by the stub (see section 4) |

Training-data attribution required by the Kokoro model card (CC BY material in the training set):

- Koniwa `tnc` - CC BY 3.0 - https://github.com/koniwa/koniwa
- SIWIS - CC BY 4.0 - https://datashare.ed.ac.uk/handle/10283/2353

Copies of the upstream model card and voice table at download time are kept in
`provenance/kokoro-README.md` and `provenance/kokoro-VOICES.md`.

## 3. What was deliberately NOT installed or enabled

- No voice cloning engines (Chatterbox / Qwen3-TTS clone paths) and no reference-audio upload path
  is reachable through Orba; the Orba provider only accepts `voice_type: "preset"` profiles and
  re-verifies engine + preset against the server before each synthesis.
- No GPU allocation, no CUDA wheels. Everything runs on CPU in an isolated `uv` venv.
- Voices whose names mirror closed-provider products (alloy, echo, onyx, nova, ...) were avoided.
- Hugging Face telemetry and Voicebox cloud features are disabled in the launcher.
- Qwen3-TTS-0.6B-CustomVoice was verified as Apache-2.0 but not downloaded (not needed for Stage A).

## 4. GPL components - current position and recommendation

1. `pedalboard` (GPLv3) is a hard import in Voicebox and is shadowed by a stub
   (`launcher/stubs/pedalboard/`) that disables the effects feature entirely. The stub is first on
   `sys.path` (launcher line 25). **2026-10-30: the distribution was uninstalled from the venv**
   (`uv pip uninstall pedalboard`; `pedalboard`, `pedalboard_native*`, `pedalboard.libs` removed,
   ~12 MB). Verified afterwards: the server-path import resolves to the stub, a plain import now
   fails (so nothing can load the GPL library by accident), the live service stayed healthy, and
   `stage-a-requirements.txt` no longer lists it, so a reinstall does not bring it back. No other
   installed distribution declares a dependency on it.
2. `phonemizer-fork` / `espeak-ng` (GPLv3+) are loaded in-process by `misaki` as the fallback for
   words outside its dictionary. This is standard for every Kokoro deployment and does not affect
   the licence of the generated audio. It does mean the *running service* links GPL code. Since the
   service is operated in-house (not distributed as a binary), there is no distribution trigger.
   If Orba Voice is ever packaged and shipped to third parties, either accept GPL terms for that
   package or swap the fallback (misaki can run without espeak at reduced OOV quality).

## 4a. ffmpeg used by the narrated-video compose step (Orba side, not Orba Voice)

- Binary: the static build shipped inside the MoneyPrinterTurbo venv
  (`imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v7.0.2`, FFmpeg 7.0.2, **GPL build**: it includes
  libx264 and libass). Orba invokes it strictly as a **separate process** (`execFile`, fixed
  argument vector, no shell, no in-process linking), configured through `ORBA_FFMPEG_BIN`.
- Position: running a GPL program as a subprocess does not place Orba's own code under the GPL
  and does not trigger distribution obligations while the service is operated in-house.
- **Before commercial packaging / redistribution:** if the ffmpeg binary is shipped together with
  Orba, the GPL applies to that binary - ship its licence text and the corresponding source offer
  (or obtain the sources for the exact build from the imageio-ffmpeg release), or switch to an
  LGPL-only ffmpeg build (no libx264 -> use a different H.264 encoder or a non-GPL codec) or
  require the operator to supply their own ffmpeg. Fonts burned into subtitles are OFL-1.1
  (`BeVietnamPro-Bold.ttf`, `Charm-Regular.ttf`, hashes in `RIGHTS.json`), which permits embedding
  in rendered output; the OFL text must accompany any redistribution of the font files themselves.

## 5. Runtime isolation and access

- Bound to `127.0.0.1:17493` only (not configurable); every route requires `X-Orba-Voice-Key`
  (constant-time compare). Key file: `secrets/api-key` (0600, never logged). Verified: 401 without
  key on `/`, `/profiles`, `/docs`, `/models/status`, `/effects/presets`; public IP refuses.
- Orba's web layer talks to it only via `ORBA_VOICE_BASE_URL` + `ORBA_VOICE_API_KEY_FILE`; the key
  lives only in the client object for the duration of a request.
- Artifacts are written under the tenant-partitioned upload root, go through quarantine ->
  independent re-read -> attest -> verified before they can be served, and are only served to the
  owning user (404 for same-tenant others, 403 cross-tenant).

## 6. Statement for customer-facing deliverables

"Voices in this recording are synthetic preset voices generated with Kokoro-82M (Apache-2.0,
hexgrad/Kokoro-82M, revision f3ff3571). No real person's voice was cloned. Kokoro's training data
includes CC BY material from Koniwa (CC BY 3.0) and SIWIS (CC BY 4.0)."
