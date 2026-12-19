"""Read-only staging proposal checks. Never grants authorization or starts a process."""
import hashlib
import time
import json
import math
import re
import sys
from pathlib import Path


def _validate(proposal, inventory, manifest=None, now=None):
    now = time.time() if now is None else now
    errors = []
    if proposal.get("upstream_commit") != "97845dc88f43a9827097a18392f2318561d0d43b":
        errors.append("UPSTREAM_REVISION_NOT_REVIEWED")
    image = proposal.get("image_digest")
    if not isinstance(image, str) or not re.fullmatch(r"[^\s]+@sha256:[a-f0-9]{64}", image):
        errors.append("IMMUTABLE_IMAGE_REQUIRED")
    if proposal.get("server_owner") != "Orba":
        errors.append("ORBA_DEDICATED_SERVER_REQUIRED")
    if not proposal.get("selected_host_id") or inventory.get("host_id") != proposal.get("selected_host_id"):
        errors.append("EXPLICIT_OBSERVED_HOST_REQUIRED")
    captured = inventory.get("captured_at")
    if type(captured) not in (int, float) or not math.isfinite(captured) or not 0 <= now - captured <= 300:
        errors.append("FRESH_INVENTORY_REQUIRED")
    reference = proposal.get("allocation_reference")
    allocation = inventory.get("allocation", {})
    if not isinstance(reference, str) or not reference.strip() or allocation.get("reference") != reference or allocation.get("gpu_uuid") != proposal.get("selected_gpu_uuid") or allocation.get("purpose") != "wangp-isolated-evaluation":
        errors.append("EXPLICIT_ALLOCATION_EVIDENCE_REQUIRED")
    expires = allocation.get("expires_at")
    if type(expires) not in (int, float) or not math.isfinite(expires) or expires <= now:
        errors.append("ALLOCATION_EXPIRED_OR_UNKNOWN")
    if any(proposal.get(key) != [] for key in ("bridge_changes", "bridge_mounts", "shared_service_changes")) or inventory.get("bridge_non_interference_reviewed") is not True:
        errors.append("CRITICAL_BRIDGE_MUST_REMAIN_UNTOUCHED")
    if any(proposal.get(key) is not False for key in ("host_network", "host_pid", "host_ipc", "privileged")):
        errors.append("HOST_ISOLATION_REQUIRED")
    lock = proposal.get("dependency_lock_sha256")
    if not isinstance(lock, str) or not re.fullmatch(r"[a-f0-9]{64}", lock):
        errors.append("REVIEWED_DEPENDENCY_LOCK_REQUIRED")
    if proposal.get("generation_preview") != "rgb" or proposal.get("text_encoder") != "bf16" or proposal.get("offline") is not True:
        errors.append("REVIEWED_WORKFLOW_REQUIRED")
    uuid = proposal.get("selected_gpu_uuid")
    matches = [g for g in inventory.get("gpus", []) if uuid and g.get("uuid") == uuid]
    if len(matches) != 1:
        errors.append("EXPLICIT_OBSERVED_GPU_REQUIRED")
    else:
        gpu = matches[0]
        if type(gpu.get("index")) is not int or gpu.get("index", -1) < 0 or gpu.get("owner") != "Orba":
            errors.append("INVALID_OR_NON_ORBA_GPU")
        if gpu.get("active_processes") != []:
            errors.append("GPU_OCCUPANCY_NOT_CLEAR")
        free = gpu.get("free_vram_mib")
        if type(free) not in (int, float) or not math.isfinite(free) or free < 24576:
            errors.append("VRAM_BUDGET_NOT_ESTABLISHED")
    for key, limit in [("available_ram_mib", 65536), ("free_disk_bytes", 64424509440)]:
        value = inventory.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or not value >= limit:
            errors.append(key.upper() + "_INSUFFICIENT_OR_UNKNOWN")
    if type(proposal.get("concurrency")) is not int or proposal.get("concurrency") != 1:
        errors.append("CONCURRENCY_MUST_BE_ONE")
    if proposal.get("public_ports") != [] or proposal.get("network") != "none":
        errors.append("OFFLINE_PRIVATE_RUNTIME_REQUIRED")
    if proposal.get("read_only_root") is not True or proposal.get("no_new_privileges") is not True or proposal.get("cap_drop") != ["ALL"]:
        errors.append("CONTAINER_HARDENING_REQUIRED")
    if manifest is None:
        errors.append("ASSET_MANIFEST_REQUIRED")
    else:
        manifest_hash = hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        assets = manifest.get("assets", [])
        paths = [a.get("path") for a in assets]
        expected_paths = {"wan2.1_text2video_1.3B_mbf16.safetensors", "umt5-xxl/models_t5_umt5-xxl-enc-bf16.safetensors", "Wan2.1_VAE.safetensors", "Wan2.1_VAE_upscale2x_imageonly_real_v1.safetensors"}
        expected_paths.update("umt5-xxl/" + p for p in ("special_tokens_map.json", "spiece.model", "tokenizer.json", "tokenizer_config.json"))
        expected_paths.update("xlm-roberta-large/" + p for p in ("models_clip_open-clip-xlm-roberta-large-vit-huge-14-bf16.safetensors", "sentencepiece.bpe.model", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json"))
        valid = len(paths) == len(expected_paths) and set(paths) == expected_paths
        valid = valid and all(type(a.get("bytes")) is int and a["bytes"] > 0 and re.fullmatch(r"[a-f0-9]{64}", str(a.get("sha256", ""))) for a in assets)
        valid = valid and sum(a["bytes"] for a in assets) == manifest.get("total_bytes")
        valid = valid and manifest.get("revision") == proposal.get("model_revision") == "a4c0cc35033229072cb6d5a92952c3d51716837f"
        if not valid or manifest_hash != proposal.get("asset_manifest_sha256"):
            errors.append("ASSET_MANIFEST_MISMATCH")
    if proposal.get("asset_manifest_complete") is not True:
        errors.append("ANCILLARY_ASSET_MANIFEST_INCOMPLETE")
    return {"resource_checks_passed": not errors, "blockers": errors,
            "deployment_authorized": False, "generation_performed": False, "commercial_backend_allowed": False}


def validate(proposal, inventory, manifest=None, now=None):
    try:
        if not isinstance(proposal, dict) or not isinstance(inventory, dict):
            raise TypeError("Objects required")
        return _validate(proposal, inventory, manifest, now)
    except (TypeError, ValueError, AttributeError, KeyError, OverflowError):
        return {"resource_checks_passed": False, "blockers": ["MALFORMED_PREFLIGHT_INPUT"],
                "deployment_authorized": False, "generation_performed": False, "commercial_backend_allowed": False}


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: preflight.py proposal.json captured-inventory.json (read-only)")
    result = validate(json.loads(Path(sys.argv[1]).read_text()), json.loads(Path(sys.argv[2]).read_text()), json.loads(Path(__file__).with_name("asset-manifest.json").read_text()))
    print(json.dumps(result, indent=2))
    return 2  # Archived commercial candidate; resource checks cannot authorize activation.


if __name__ == "__main__":
    raise SystemExit(main())
