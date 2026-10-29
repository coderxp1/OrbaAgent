"""Check staged lock inputs without downloads, installation, authorization or execution."""
import hashlib
import json
from pathlib import Path
import re


def validate(root):
    root = Path(root); plan = json.loads((root / "environment-plan.json").read_text()); errors = []
    for name, expected in plan.get("lock_files", {}).items():
        if Path(name).name != name or not (root / name).is_file() or hashlib.sha256((root / name).read_bytes()).hexdigest() != expected:
            errors.append("LOCK_HASH_MISMATCH:" + name)
    required = {"requirements-cu128.lock", "python-artifacts.lock.json", "system-packages.lock.json", "python-runtime.lock.json", "build-requirements.lock"}
    if set(plan.get("lock_files", {})) != required: errors.append("LOCK_COVERAGE_INCOMPLETE")
    python = json.loads((root / "python-artifacts.lock.json").read_text())
    packages = python.get("packages", [])
    if len(packages) != 329 or len({p["name"] for p in packages}) != 329: errors.append("PYTHON_PACKAGE_COVERAGE")
    lock = (root / "requirements-cu128.lock").read_text()
    for item in packages:
        if not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]) or item["url"] not in lock or "--hash=sha256:" + item["sha256"] not in lock: errors.append("PYTHON_ARTIFACT_MISMATCH")
    if hashlib.sha256(lock.encode()).hexdigest() != python.get("runtime_lock_sha256"): errors.append("PYTHON_LOCK_FINGERPRINT")
    system = json.loads((root / "system-packages.lock.json").read_text()); names = {p["name"] for p in system["packages"]}
    if len(names) != 307 or len(system["packages"]) != 307 or not set(system["roots"]) <= names: errors.append("SYSTEM_PACKAGE_COVERAGE")
    for item in system["packages"]:
        if not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]) or item["bytes"] <= 0 or not item["version"]: errors.append("SYSTEM_PACKAGE_PIN")
    if any(edge["from"] not in names or edge["to"] not in names for edge in system["dependency_edges"]): errors.append("SYSTEM_DEPENDENCY_GAP")
    if not all(s.get("signature_valid") and s.get("signer_fingerprints") for s in system["sources"]): errors.append("SIGNED_INDEX_EVIDENCE_REQUIRED")
    return {"lock_inputs_valid": not errors, "errors": sorted(set(errors)), "runtime_packages": len(packages), "system_packages": len(names), "environment_ready": False, "deployment_authorized": False, "generation_performed": False,
            "remaining_gates": ["SOURCE_WHEEL_BUILDS", "LEGAL_REVIEW_DIFFQ_NC", "FINAL_IMAGE_SBOM", "OFFLINE_IMPORTS", "ACTUAL_DRIVER_H200_INVENTORY", "EXPLICIT_INFRASTRUCTURE_AUTHORIZATION"]}


if __name__ == "__main__":
    print(json.dumps(validate(Path(__file__).parent), indent=2))
