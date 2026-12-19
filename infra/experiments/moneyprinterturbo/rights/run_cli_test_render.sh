#!/usr/bin/env bash
# Rights-cleared verification render through the installed CLI (no HTTP API, no services).
# The CLI is the only installed entry point that accepts an owned narration file from the host
# (allow_server_file_input); the HTTP API resolves custom_audio_file strictly inside the task dir.
set -euo pipefail
MPT_ROOT="${MPT_ROOT:-/home/orba-ai/moneyprinterturbo}"
OUT="${1:-${MPT_RIGHTS_OUT:-/home/orba-ai/orba-phase2/mpt-rights}}"
TASK_ID="${TASK_ID:-$(python3 -c 'import uuid;print(uuid.uuid4())')}"
test -f "$OUT/RIGHTS.json" || { echo "RIGHTS.json missing; run build_rights_manifest.py" >&2; exit 2; }
MATERIALS=$(ls "$OUT"/footage/*.mp4 | paste -sd, -)
NARRATION=$(ls "$OUT"/narration/*.wav | head -n1)
cd "$MPT_ROOT"
exec venv/bin/python cli.py \
  --task-id "$TASK_ID" \
  --video-subject "Orba rights-cleared verification" \
  --video-script "Synthetic verification render. Footage, narration and font are owned or OFL licensed." \
  --video-source local --video-materials "$MATERIALS" \
  --video-aspect 9:16 --video-concat-mode sequential --video-clip-duration 4 --video-count 1 \
  --custom-audio-file "$NARRATION" \
  --bgm-type none --no-subtitle-enabled --font-name BeVietnamPro-Bold.ttf \
  --n-threads 2
