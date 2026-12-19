#!/usr/bin/env python3
"""Build RIGHTS.json for the Orba MoneyPrinterTurbo adapter (parseRightsManifest contract).

Every footage/narration file gets its SHA-256; fonts are accepted only if the installed font
file embeds an SIL OFL licence in its OpenType name table (nameID 13/14), so a licence claim
is verified against the binary rather than asserted.
"""
from __future__ import annotations
import hashlib, json, os, shutil, struct, sys, time

MPT_ROOT = os.environ.get("MPT_ROOT", "/home/orba-ai/moneyprinterturbo")
RIGHTS_HOLDER = os.environ.get("RIGHTS_HOLDER", "Orba (synthetic, generated in-house)")

def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def font_names(path: str) -> dict[int, str]:
    data = open(path, "rb").read()
    off = struct.unpack(">I", data[12:16])[0] if data[:4] == b"ttcf" else 0
    num = struct.unpack(">H", data[off + 4 : off + 6])[0]
    out: dict[int, str] = {}
    for i in range(num):
        rec = off + 12 + 16 * i
        if data[rec : rec + 4] != b"name":
            continue
        o, l = struct.unpack(">II", data[rec + 8 : rec + 16])
        t = data[o : o + l]
        cnt, so = struct.unpack(">HH", t[2:6])
        for j in range(cnt):
            pid, _eid, _lid, nid, ln, noff = struct.unpack(">HHHHHH", t[6 + 12 * j : 18 + 12 * j])
            if nid in (0, 13, 14) and nid not in out:
                raw = t[so + noff : so + noff + ln]
                try:
                    out[nid] = raw.decode("utf-16-be") if pid in (0, 3) else raw.decode("latin-1")
                except UnicodeDecodeError:
                    pass
    return out

def verified_ofl_font(file_name: str, out: str | None = None) -> dict:
    path = os.path.join(MPT_ROOT, "resource", "fonts", file_name)
    if out:
        # OFL-1.1 permits redistribution of the unmodified font; keep a byte-identical copy in the
        # rights root so the local compose step (subtitle burn-in) never reads from the MPT tree.
        os.makedirs(os.path.join(out, "fonts"), exist_ok=True)
        dst = os.path.join(out, "fonts", file_name)
        if not os.path.exists(dst) or sha256(dst) != sha256(path):
            shutil.copyfile(path, dst)
            os.chmod(dst, 0o600)
    names = font_names(path)
    licence = names.get(13, "")
    if "SIL Open Font License" not in licence:
        raise SystemExit(f"{file_name}: no SIL OFL licence embedded; refusing to clear it")
    return {
        "fileName": file_name,
        "license": "OFL-1.1",
        "source": f"installed MoneyPrinterTurbo resource/fonts/{file_name}; name table: {names.get(14, '')}".strip(),
        "sha256": sha256(path),
        "copyright": names.get(0, "")[:200],
    }

KOKORO_MODEL = "hexgrad/Kokoro-82M"
KOKORO_REVISION = os.environ.get("ORBA_KOKORO_REVISION", "f3ff3571791e")
KOKORO_RIGHTS = (
    "Synthetic preset voice from Kokoro-82M (Apache-2.0 weights; model card states training audio was "
    "permissive/public-domain/synthetic). No real person is cloned and no reference audio is uploaded. "
    "Attribution notice required for CC BY training data (Koniwa tnc CC BY 3.0, SIWIS CC BY 4.0) is kept in "
    "orba-voice/LICENSES-AND-PROVENANCE.md. Served by Orba Voice (Voicebox, MIT) on loopback with API key."
)


def orba_voices() -> list[dict]:
    """Preset voices exposed to users through Orba Voice. Profile ids come from the live server
    (ORBA_VOICE_PROFILES='role=profileUuid:preset,...') so the manifest never guesses them; the
    provider re-checks engine+preset against the server before every synthesis."""
    spec = os.environ.get("ORBA_VOICE_PROFILES", "").strip()
    if not spec:
        return []
    voices = []
    for item in spec.split(","):
        role, _, rest = item.strip().partition("=")
        profile_id, _, preset = rest.partition(":")
        if not role or not profile_id or not preset:
            raise SystemExit(f"bad ORBA_VOICE_PROFILES entry: {item!r}")
        voices.append({
            "voiceId": role,
            "provider": "orba-voice",
            "engine": "kokoro",
            "presetVoiceId": preset,
            "profileId": profile_id,
            "license": "Apache-2.0",
            "model": KOKORO_MODEL,
            "modelRevision": KOKORO_REVISION,
            "rights": KOKORO_RIGHTS,
        })
    return voices


def main() -> None:
    out = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("MPT_RIGHTS_OUT", "/home/orba-ai/orba-phase2/mpt-rights")
    footage = []
    for name in sorted(os.listdir(os.path.join(out, "footage"))):
        if not name.endswith(".mp4"):
            continue
        footage.append({
            "file": name,
            "sha256": sha256(os.path.join(out, "footage", name)),
            "license": "owned-synthetic",
            "source": "ffmpeg lavfi (testsrc2/gradients/color) via make_rights_cleared_assets.sh; no third-party material",
            "rightsHolder": RIGHTS_HOLDER,
        })
    narration = [{
        # Installed server feature (app/services/voice.py NO_VOICE_NAME): a silent placeholder
        # track generated locally by ffmpeg. No TTS call, no third-party rights involved.
        "voiceName": "no-voice",
        "provider": "moneyprinterturbo-builtin",
        "rights": "silent placeholder generated locally by ffmpeg; no speech, no third-party rights",
    }]
    for name in sorted(os.listdir(os.path.join(out, "narration"))):
        if not name.endswith((".wav", ".mp3", ".m4a")):
            continue
        narration.append({
            "audioFile": name,
            "sha256": sha256(os.path.join(out, "narration", name)),
            "provider": "owner",
            "rights": "owned-synthetic audio (sine), generated in-house; not speech, verification only",
        })
    if not footage or not narration:
        raise SystemExit("no footage/narration generated; run make_rights_cleared_assets.sh first")
    manifest = {
        "version": 1,
        "schema": "orba.mpt.rights/1",
        "generatedAt": int(time.time()),
        "footage": footage,
        "narration": narration,
        "fonts": [verified_ofl_font("BeVietnamPro-Bold.ttf", out), verified_ofl_font("Charm-Regular.ttf", out)],
        "voices": orba_voices(),
        "notCleared": [
            "Edge/azure-tts-v1 voices (no commercial licence on file)",
            "MicrosoftYaHei*.ttc, STHeiti*.ttc, 'UTM Kabel KT.ttf' (proprietary / unverified)",
            "~/mpt_clips TikTok-ID-tagged footage",
        ],
    }
    path = os.path.join(out, "RIGHTS.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    print(path)

if __name__ == "__main__":
    main()
