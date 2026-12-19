"""Read-only, explicit-root MPT inventory. Never imports MPT or starts a service/job."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import tomllib
from urllib.parse import urlsplit

PUBLIC = {"llm_provider", "subtitle_provider", "enable_redis", "max_concurrent_tasks", "max_queued_tasks", "upload_post_enabled", "upload_post_auto_upload", "upload_post_platforms", "voice_name", "font_name", "bgm_type", "model_size", "device", "compute_type", "video_codec", "material_concurrency", "video_clip_concurrency", "ffmpeg_concat_timeout_seconds", "ffmpeg_tts_timeout_seconds"}
SOURCE = ["LICENSE", "pyproject.toml", "requirements.txt", "uv.lock", "main.py", "app/models/schema.py", "app/models/const.py", "app/controllers/v1/video.py", "app/services/state.py", "app/services/task.py"]

def safe_file(root, name):
    path = root / name
    if not path.exists(): return None
    real = path.resolve()
    if root not in real.parents or not real.is_file(): raise ValueError("Path outside supplied installation")
    return real


def inspect(root):
    root = Path(root).resolve(strict=True)
    if not root.is_dir(): raise ValueError("Installation directory required")
    result = {"scope": "explicit supplied installation directory, read-only", "root": str(root), "source_files": [], "safe_configuration": {}, "credential_presence": {}, "assets": {}, "job_started": False, "installation_modified": False}
    for name in SOURCE:
        path = safe_file(root, name)
        if path is None: continue
        if path.stat().st_size > 5 * 1024 * 1024: raise ValueError("Source file exceeds inspection cap")
        data = path.read_bytes(); result["source_files"].append({"path": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    project = safe_file(root, "pyproject.toml")
    if project is not None:
        metadata = tomllib.loads(project.read_text()).get("project", {})
        result["declared_package"] = {key: metadata[key] for key in ("name", "version") if isinstance(metadata.get(key), str) and re.fullmatch(r"[A-Za-z0-9_.+-]{1,100}", metadata[key])}
    result["running_version_verified"] = False
    config = safe_file(root, "config.toml")
    if config is not None:
        if config.stat().st_size > 1024 * 1024: raise ValueError("Configuration exceeds inspection cap")
        data = tomllib.loads(config.read_text())
        for section, values in data.items():
            if not isinstance(values, dict): continue
            for key, value in values.items():
                full = section + "." + key
                if key in PUBLIC:
                    if key in {"enable_redis", "upload_post_enabled", "upload_post_auto_upload"}:
                        safe = value if type(value) is bool else "invalid type"
                    elif key in {"max_concurrent_tasks", "max_queued_tasks", "material_concurrency", "video_clip_concurrency", "ffmpeg_concat_timeout_seconds", "ffmpeg_tts_timeout_seconds"}:
                        safe = value if type(value) is int and 0 <= value <= 10000 else "invalid type/range"
                    elif key == "upload_post_platforms":
                        safe = value if isinstance(value, list) and all(v in {"tiktok", "instagram", "youtube"} for v in value) else "unrecognized platforms"
                    else:
                        safe = value if isinstance(value, str) and len(value) <= 160 and not re.search(r"[\x00-\x1f\x7f]", value) and not any(c in value for c in ("?", "=", "://")) else "invalid public value"
                    result["safe_configuration"][full] = safe
                elif key.lower().endswith(("_key", "_keys", "_token", "_secret", "_password")) or key.lower() in {"key", "token", "secret", "password"}:
                    result["credential_presence"][full] = bool(value)
                elif key.endswith(("base_url", "endpoint")) and isinstance(value, str):
                    try:
                        parsed = urlsplit(value)
                        result["safe_configuration"][full + ".origin"] = parsed.scheme + "://" + (parsed.hostname or "") + ((":" + str(parsed.port)) if parsed.port else "")
                    except ValueError:
                        result["safe_configuration"][full + ".origin"] = "invalid endpoint"
    else: result["configuration_status"] = "not present at supplied root"
    for relative in ("resource/fonts", "resource/songs", "models"):
        folder = root / relative; rows = []
        if folder.exists():
            if root not in folder.resolve().parents: raise ValueError("Asset directory outside supplied installation")
            for path in sorted(folder.iterdir())[:200]:
                rows.append({"name": path.name, "symlink": path.is_symlink(), "bytes": path.lstat().st_size, "directory": path.is_dir() if not path.is_symlink() else False})
        result["assets"][relative] = rows
    # METADATA reads only: do not execute/import the environment or auto-install anything.
    dependencies = []
    environment = root / ".venv"
    if environment.exists() and root not in environment.resolve().parents: raise ValueError("Environment outside supplied installation")
    for path in sorted(root.glob(".venv/lib/python*/site-packages/*.dist-info/METADATA"))[:1000]:
        if root not in path.resolve().parents: raise ValueError("Dependency metadata outside supplied installation")
        if path.stat().st_size > 2 * 1024 * 1024: continue
        fields = {}
        for line in path.read_text(errors="replace").splitlines():
            if not line: break
            key, _, value = line.partition(":")
            if key in ("Name", "Version", "License-Expression"): fields[key] = value.strip()[:500]
        dependencies.append(fields)
    result["dependency_metadata"] = dependencies
    result["dependency_inventory_complete"] = False
    result["limits"] = ["No proof of running source/configuration", "Only conventional .venv metadata; container/other environments need their own inventory", "No binary execution or GPU inspection", "No asset rights or provider service license inferred"]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("installation_root"); args = parser.parse_args()
    print(json.dumps(inspect(args.installation_root), indent=2))
