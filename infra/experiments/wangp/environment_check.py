"""Read-only inventory audit. It cannot install, build, allocate or authorize execution."""
import json
import re
from pathlib import Path

REQUIREMENTS_SHA256 = "42ee6e29311270c5da147e68d231d655fed47acc8f122e70a839fb9437b7ec06"
UPSTREAM = "97845dc88f43a9827097a18392f2318561d0d43b"

def _audit(plan, inventory):
    errors = []
    blockers = []
    if not isinstance(plan, dict) or not isinstance(inventory, dict):
        return {"inventory_valid": False, "errors": ["OBJECTS_REQUIRED"], "blockers": ["ENVIRONMENT_NOT_VALIDATED"], "environment_ready": False, "deployment_authorized": False}
    if plan.get("source_commit") != UPSTREAM or inventory.get("source_commit") != UPSTREAM:
        errors.append("UPSTREAM_MISMATCH")
    if plan.get("upstream_requirements_sha256") != REQUIREMENTS_SHA256 or inventory.get("requirements_sha256") != REQUIREMENTS_SHA256:
        errors.append("REQUIREMENTS_FINGERPRINT_MISMATCH")
    rows = inventory.get("requirements")
    if not isinstance(rows, list) or not rows or not all(isinstance(row, dict) for row in rows):
        errors.append("REQUIREMENTS_REQUIRED")
        rows = []
    active = [r for r in rows if r.get("active") is True]
    counts = {kind: sum(r.get("pin_kind") == kind for r in active) for kind in ("exact", "range", "unbounded", "direct-url")}
    if len(rows) != inventory.get("rows_total") or len(active) != inventory.get("rows_active") or counts != inventory.get("active_pin_kinds"):
        errors.append("INVENTORY_COUNTS_MISMATCH")
    if len(rows) != 107 or len(active) != 100:
        errors.append("REVIEWED_REQUIREMENT_SET_MISMATCH")
    if any(type(r.get("active")) is not bool or not isinstance(r.get("name"), str) or not r.get("name") for r in rows):
        errors.append("MALFORMED_REQUIREMENT")
    if counts["range"] or counts["unbounded"]:
        blockers.append("UNPINNED_DIRECT_REQUIREMENTS")
    if counts["direct-url"]:
        blockers.append("DIRECT_URL_HASH_SELECTION_REQUIRED")
    metadata = inventory.get("exact_requirement_metadata")
    if not isinstance(metadata, list) or not all(isinstance(m, dict) for m in metadata):
        errors.append("EXACT_RELEASE_METADATA_REQUIRED")
        metadata = []
    fixed = {(r.get("name"), r.get("version")) for r in active if r.get("pin_kind") == "exact"}
    observed = {(m.get("name"), m.get("version")) for m in metadata}
    if fixed != observed or len(metadata) != len(observed):
        errors.append("RELEASE_METADATA_COVERAGE_MISMATCH")
    for m in metadata:
        wheels = m.get("compatible_wheel_candidates")
        if not isinstance(wheels, list) or not wheels:
            blockers.append("EXTERNAL_INDEX_OR_SOURCE_BUILD_REVIEW_REQUIRED:" + str(m.get("name")))
            continue
        for wheel in wheels:
            if not isinstance(wheel, dict) or not re.fullmatch(r"[a-f0-9]{64}", str(wheel.get("sha256", ""))) or type(wheel.get("bytes")) is not int or wheel["bytes"] <= 0:
                errors.append("INVALID_WHEEL_METADATA")
    # Complete component enumeration is not an executable lock. Boolean readiness
    # declarations and hash-shaped strings must never bypass unresolved evidence.
    blockers += ["LOCK_FILES_REQUIRE_SEPARATE_VALIDATION", "SOURCE_WHEEL_BUILDS_REQUIRED", "ORT_CUDA_COMPATIBILITY_REVIEW_REQUIRED", "FINAL_IMAGE_AND_OFFLINE_IMPORT_PROOF_REQUIRED"]
    return {"inventory_valid": not errors, "errors": sorted(set(errors)), "blockers": sorted(set(blockers)),
            "active_direct_requirements": len(active), "environment_ready": False, "deployment_authorized": False}

def audit(plan, inventory):
    try:
        return _audit(plan, inventory)
    except (TypeError, ValueError, AttributeError, KeyError, OverflowError):
        return {"inventory_valid": False, "errors": ["MALFORMED_ENVIRONMENT_INPUT"], "blockers": ["ENVIRONMENT_NOT_VALIDATED"], "environment_ready": False, "deployment_authorized": False}

if __name__ == "__main__":
    root = Path(__file__).parent
    result = audit(json.loads((root / "environment-plan.json").read_text()), json.loads((root / "dependency-inventory.json").read_text()))
    print(json.dumps(result, indent=2))
    raise SystemExit(2)
