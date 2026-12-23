"""Offline read-only review verification. No extraction, subprocess, network or deployment."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import zipfile


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_path(name):
    p = PurePosixPath(name)
    return bool(name) and not p.is_absolute() and ".." not in p.parts and "\\" not in name and str(p) == name


def verify(archive, expected_sha256=None, source_root=None):
    archive = Path(archive)
    if archive.stat().st_size > 100 * 1024 * 1024:
        raise ValueError("Archive too large")
    archive_hash = sha(archive.read_bytes())
    if expected_sha256 is not None and archive_hash != expected_sha256:
        raise ValueError("Archive hash mismatch")
    with zipfile.ZipFile(archive) as z:
        names = z.namelist()
        if len(names) != len(set(names)) or not all(safe_path(n) for n in names):
            raise ValueError("Unsafe or duplicate archive path")
        if sum(i.file_size for i in z.infolist()) > 100 * 1024 * 1024:
            raise ValueError("Expanded archive too large")
        checksums = json.loads(z.read("checksums.json"))
        if set(checksums) != set(names) - {"checksums.json"}:
            raise ValueError("Checksum coverage mismatch")
        for name, digest in checksums.items():
            if sha(z.read(name)) != digest:
                raise ValueError("Entry hash mismatch: " + name)
        manifest = json.loads(z.read("source-manifest.json"))
        review = json.loads(z.read("review-manifest.json"))
        if review["candidate_id"] != "worktree-sha256:" + sha(z.read("source-manifest.json")):
            raise ValueError("Candidate identity mismatch")
        for name, digest in review["patch_sha256"].items():
            if sha(z.read(name)) != digest:
                raise ValueError("Patch hash mismatch")
        preservation = json.loads(z.read("preservation.json"))
        for row in preservation["protected_files"]:
            name = row["path"]
            if not safe_path(name) or row["before_sha256"] != row["after_sha256"] or manifest.get(name) != row["after_sha256"]:
                raise ValueError("Preservation mismatch: " + name)
        if source_root is not None:
            root = Path(source_root).resolve()
            for name, digest in manifest.items():
                if not safe_path(name):
                    raise ValueError("Unsafe source path")
                target = (root / name).resolve()
                if root not in target.parents or sha(target.read_bytes()) != digest:
                    raise ValueError("Source drift: " + name)
        return {"archive_sha256": archive_hash, "candidate_id": review["candidate_id"],
                "entries_verified": len(checksums), "source_files": len(manifest),
                "source_root_verified": source_root is not None,
                "m0_accepted": False, "deployment_authorized": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    parser.add_argument("--sha256")
    parser.add_argument("--source-root")
    args = parser.parse_args()
    print(json.dumps(verify(args.archive, args.sha256, args.source_root), indent=2))
