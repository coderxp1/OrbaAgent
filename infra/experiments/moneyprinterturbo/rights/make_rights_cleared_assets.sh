#!/usr/bin/env bash
# Generate a fully owned, rights-cleared asset set for MoneyPrinterTurbo verification renders.
# - Footage: synthetic ffmpeg lavfi sources (testsrc2 / gradients / color). No third-party content.
# - Narration: synthetic owned audio (sine sweep). It is NOT speech; it exists so the render
#   pipeline (audio duration -> clip scheduling -> mux) can be verified without an uncleared TTS.
# - Fonts: Be Vietnam Pro / Charm as shipped by the installation (SIL OFL 1.1 embedded in the
#   font name table, verified by build_rights_manifest.py). Nothing is added to the installation.
# Uses the ffmpeg binary bundled with the installation's imageio-ffmpeg (read-only use).
set -euo pipefail
MPT_ROOT="${MPT_ROOT:-/home/orba-ai/moneyprinterturbo}"
OUT="${1:-${MPT_RIGHTS_OUT:-/home/orba-ai/orba-phase2/mpt-rights}}"
FFMPEG="$("$MPT_ROOT/venv/bin/python" -c 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())')"
mkdir -p "$OUT/footage" "$OUT/narration"
DUR="${CLIP_SECONDS:-4}"
common=(-hide_banner -loglevel error -y)
enc=(-t "$DUR" -an -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 23)
"$FFMPEG" "${common[@]}" -f lavfi -i "testsrc2=size=1080x1920:rate=30" "${enc[@]}" "$OUT/footage/orba-synthetic-01.mp4"
"$FFMPEG" "${common[@]}" -f lavfi -i "gradients=size=1080x1920:rate=30:speed=0.05" "${enc[@]}" "$OUT/footage/orba-synthetic-02.mp4"
"$FFMPEG" "${common[@]}" -f lavfi -i "color=c=0x1f3a5f:size=1080x1920:rate=30,hue=H=2*PI*t/${DUR}" "${enc[@]}" "$OUT/footage/orba-synthetic-03.mp4"
NARR="${NARRATION_SECONDS:-11}"
"$FFMPEG" -hide_banner -loglevel error -y -f lavfi -i "sine=frequency=220:sample_rate=44100,aeval=val(0)*0.3|val(0)*0.3:c=stereo" -t "$NARR" -c:a pcm_s16le "$OUT/narration/orba-synthetic-narration.wav"
echo "assets written to $OUT"
