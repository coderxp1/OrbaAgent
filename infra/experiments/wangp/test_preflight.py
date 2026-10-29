import copy
import json
import unittest
import time
from pathlib import Path
from preflight import validate as validate_proposal

MANIFEST = json.loads(Path(__file__).with_name("asset-manifest.json").read_text())
def validate(proposal, inventory):
    return validate_proposal(proposal, inventory, MANIFEST)


class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.proposal = json.loads(Path(__file__).with_name("proposal.json").read_text())
        self.proposal.update(selected_gpu_uuid="GPU-SYNTHETIC-EVALUATION", image_digest="example.invalid/eval@sha256:" + "a" * 64, asset_manifest_complete=True)
        self.proposal.update(selected_host_id="synthetic-host", allocation_reference="synthetic-authorization", dependency_lock_sha256="b" * 64)
        self.inventory = {"gpus": [{"uuid": "GPU-SYNTHETIC-EVALUATION", "index": 2, "owner": "Orba", "active_processes": [], "free_vram_mib": 32768}], "available_ram_mib": 65536, "free_disk_bytes": 80 * 1024**3}

        self.inventory.update(host_id="synthetic-host", captured_at=time.time(), bridge_non_interference_reviewed=True,
                              allocation={"reference": "synthetic-authorization", "purpose": "wangp-isolated-evaluation", "gpu_uuid": "GPU-SYNTHETIC-EVALUATION", "expires_at": time.time() + 60})

    def test_pass_is_not_authorization_or_generation(self):
        result = validate(self.proposal, self.inventory)
        self.assertTrue(result["resource_checks_passed"])
        self.assertFalse(result["deployment_authorized"])
        self.assertFalse(result["generation_performed"])

    def test_shipped_proposal_fails_closed(self):
        proposal = json.loads(Path(__file__).with_name("proposal.json").read_text())
        self.assertFalse(validate(proposal, {})["resource_checks_passed"])

    def test_gpu_zero_and_one_can_pass_with_explicit_orba_allocation(self):
        for index in (0, 1):
            with self.subTest(index=index):
                self.inventory["gpus"][0]["index"] = index
                self.assertTrue(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_occupied_or_unknown_occupancy_fails(self):
        for processes in (None, [123]):
            with self.subTest(processes=processes):
                self.inventory["gpus"][0]["active_processes"] = processes
                self.assertIn("GPU_OCCUPANCY_NOT_CLEAR", validate(self.proposal, self.inventory)["blockers"])

    def test_no_public_interface(self):
        self.proposal["public_ports"] = [7860]
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_no_unpinned_image(self):
        self.proposal["image_digest"] = "eval:latest"
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_insufficient_resources(self):
        for field in ("available_ram_mib", "free_disk_bytes"):
            with self.subTest(field=field):
                inventory = copy.deepcopy(self.inventory); inventory[field] = 0
                self.assertFalse(validate(self.proposal, inventory)["resource_checks_passed"])

    def test_low_vram_fails(self):
        self.inventory["gpus"][0]["free_vram_mib"] = 8192
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_parallel_generation_fails(self):
        self.proposal["concurrency"] = 2
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_unknown_gpu_fails(self):
        self.proposal["selected_gpu_uuid"] = "unknown"
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_missing_ancillary_manifest_fails(self):
        self.proposal["asset_manifest_complete"] = False
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_hardening_required(self):
        self.proposal["read_only_root"] = False
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_no_allocation_is_not_permission(self):
        self.proposal["allocation_reference"] = None
        self.assertIn("EXPLICIT_ALLOCATION_EVIDENCE_REQUIRED", validate(self.proposal, self.inventory)["blockers"])

    def test_stale_or_future_inventory_fails(self):
        for value in (time.time() - 301, time.time() + 60, None, float("nan")):
            self.inventory["captured_at"] = value
            self.assertIn("FRESH_INVENTORY_REQUIRED", validate(self.proposal, self.inventory)["blockers"])

    def test_expired_allocation_fails(self):
        self.inventory["allocation"]["expires_at"] = time.time() - 1
        self.assertIn("ALLOCATION_EXPIRED_OR_UNKNOWN", validate(self.proposal, self.inventory)["blockers"])

    def test_bridge_is_untouchable(self):
        for field in ("bridge_changes", "bridge_mounts", "shared_service_changes"):
            proposal = copy.deepcopy(self.proposal); proposal[field] = ["forbidden"]
            self.assertIn("CRITICAL_BRIDGE_MUST_REMAIN_UNTOUCHED", validate(proposal, self.inventory)["blockers"])
        self.inventory["bridge_non_interference_reviewed"] = False
        self.assertFalse(validate(self.proposal, self.inventory)["resource_checks_passed"])

    def test_host_integration_is_forbidden(self):
        for field in ("host_network", "host_pid", "host_ipc", "privileged"):
            proposal = copy.deepcopy(self.proposal); proposal[field] = True
            self.assertIn("HOST_ISOLATION_REQUIRED", validate(proposal, self.inventory)["blockers"])

    def test_manifest_cannot_be_enabled_by_boolean_alone(self):
        self.assertIn("ASSET_MANIFEST_REQUIRED", validate_proposal(self.proposal, self.inventory)["blockers"])
        bad = copy.deepcopy(MANIFEST); bad["assets"].pop()
        self.assertIn("ASSET_MANIFEST_MISMATCH", validate_proposal(self.proposal, self.inventory, bad)["blockers"])

    def test_only_reviewed_preview_and_encoder(self):
        for key, value in (("generation_preview", "tiny_vae_video"), ("text_encoder", "int8"), ("offline", False)):
            proposal = copy.deepcopy(self.proposal); proposal[key] = value
            self.assertIn("REVIEWED_WORKFLOW_REQUIRED", validate(proposal, self.inventory)["blockers"])

    def test_dependencies_must_be_locked(self):
        self.proposal["dependency_lock_sha256"] = None
        self.assertIn("REVIEWED_DEPENDENCY_LOCK_REQUIRED", validate(self.proposal, self.inventory)["blockers"])

    def test_manifest_has_exact_selected_assets(self):
        self.assertEqual(len(MANIFEST["assets"]), 13)
        self.assertEqual(MANIFEST["total_bytes"], 17679363998)
        self.assertFalse(MANIFEST["weights_downloaded"])
        self.assertFalse(MANIFEST["runtime_closure_validated"])

    def test_malformed_json_shapes_fail_closed(self):
        for bad in (None, [], True, "x"):
            self.assertFalse(validate_proposal(bad, self.inventory, MANIFEST)["resource_checks_passed"])
            self.assertFalse(validate_proposal(self.proposal, bad, MANIFEST)["resource_checks_passed"])
        for key, value in (("allocation", None), ("gpus", [None]), ("gpus", True)):
            bad = copy.deepcopy(self.inventory); bad[key] = value
            self.assertIn("MALFORMED_PREFLIGHT_INPUT", validate_proposal(self.proposal, bad, MANIFEST)["blockers"])
        manifest = copy.deepcopy(MANIFEST); manifest["assets"][0]["path"] = []
        self.assertIn("MALFORMED_PREFLIGHT_INPUT", validate_proposal(self.proposal, self.inventory, manifest)["blockers"])

    def test_commercial_backend_is_withdrawn_even_if_resource_checks_pass(self):
        result = validate(self.proposal, self.inventory)
        self.assertTrue(result["resource_checks_passed"])
        self.assertFalse(result["commercial_backend_allowed"])
        self.assertFalse(result["deployment_authorized"])


if __name__ == "__main__":
    unittest.main()
