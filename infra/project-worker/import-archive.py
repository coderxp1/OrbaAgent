"""Extract a private project import into a fresh staging directory inside the guest."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import unicodedata
import zipfile

EXCLUDED = {".git", "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", "__pycache__", ".venv", "dist", "build", "coverage"}
SECRET = re.compile(r"(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\.[^.]+)?|secrets(?:\.[^.]+)?|.*\.(?:pem|key|p12|pfx))", re.I)


def extract(archive, target, limit):
    total = count = 0
    names = {}
    manifest = hashlib.sha256()
    with zipfile.ZipFile(archive) as source:
        for entry in source.infolist():
            name = entry.orig_filename
            directory = entry.is_dir()
            parts = (name[:-1] if directory else name).split("/")
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if (mode not in (0, stat.S_IFDIR if directory else stat.S_IFREG)
                    or entry.flag_bits & 1 or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    or len(name.encode()) > 1024 or any(
                        not p or p in (".", "..") or p.endswith((" ", ".")) or
                        re.search(r"[\\:\x00-\x1f]", p) or p.lower() in EXCLUDED or SECRET.fullmatch(p)
                        for p in parts)):
                raise ValueError("Unsafe ZIP entry")
            for i in range(len(parts)):
                path = "/".join(parts[:i + 1])
                key = unicodedata.normalize("NFC", path).casefold()
                is_dir = i < len(parts) - 1 or directory
                if key in names and (names[key] != (path, True) or not is_dir):
                    raise ValueError("Conflicting ZIP paths")
                names[key] = (path, is_dir)
            dest = target.joinpath(*parts)
            if directory:
                dest.mkdir(parents=True, exist_ok=True)
                continue
            if entry.file_size > limit - total or entry.file_size > max(1024 * 1024, 200 * entry.compress_size):
                raise ValueError("Import exceeds expansion quota")
            dest.parent.mkdir(parents=True, exist_ok=True)
            size = 0
            digest = hashlib.sha256()
            with source.open(entry) as reader, dest.open("xb") as writer:
                tail = b""
                while chunk := reader.read(256 * 1024):
                    size += len(chunk)
                    if size > entry.file_size or b"PRIVATE KEY-----" in tail + chunk:
                        raise ValueError("Invalid or sensitive file")
                    tail = chunk[-32:]
                    digest.update(chunk)
                    writer.write(chunk)
            if size != entry.file_size:
                raise ValueError("Incomplete import")
            manifest.update(name.encode() + b"\0" + digest.digest())
            total += size
            count += 1
    if not count:
        raise ValueError("Empty import")
    return dict(files=count, bytes=total, manifest=manifest.hexdigest())


if __name__ == "__main__":
    print(json.dumps(extract(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))))
