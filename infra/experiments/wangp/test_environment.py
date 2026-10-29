import copy
import json
import unittest
from pathlib import Path
from environment_check import audit

ROOT = Path(__file__).parent

class EnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.plan = json.loads((ROOT / "environment-plan.json").read_text())
        self.inventory = json.loads((ROOT / "dependency-inventory.json").read_text())

    def test_shipped_inventory_is_complete_but_not_an_executable_lock(self):
        result = audit(self.plan, self.inventory)
        self.assertTrue(result["inventory_valid"])
        self.assertEqual(result["active_direct_requirements"], 100)
        self.assertFalse(result["environment_ready"])
        self.assertFalse(result["deployment_authorized"])

    def test_boolean_and_hash_shape_do_not_enable_environment(self):
        self.plan.update(dependency_lock_complete=True, dependency_lock_sha256="a" * 64, built_image_digest="example.invalid/image@sha256:" + "b" * 64)
        result = audit(self.plan, self.inventory)
        self.assertFalse(result["environment_ready"])
        self.assertIn("LOCK_FILES_REQUIRE_SEPARATE_VALIDATION", result["blockers"])

    def test_missing_requirement_fails(self):
        self.inventory["requirements"].pop()
        self.assertFalse(audit(self.plan, self.inventory)["inventory_valid"])

    def test_changed_fingerprint_fails(self):
        self.inventory["requirements_sha256"] = "0" * 64
        self.assertFalse(audit(self.plan, self.inventory)["inventory_valid"])

    def test_missing_exact_release_metadata_fails(self):
        self.inventory["exact_requirement_metadata"].pop()
        self.assertFalse(audit(self.plan, self.inventory)["inventory_valid"])

    def test_invalid_artifact_hash_fails(self):
        entry = next(m for m in self.inventory["exact_requirement_metadata"] if m["compatible_wheel_candidates"])
        entry["compatible_wheel_candidates"][0]["sha256"] = "invalid"
        self.assertFalse(audit(self.plan, self.inventory)["inventory_valid"])

    def test_ranges_urls_and_missing_wheels_are_visible_gates(self):
        blockers = audit(self.plan, self.inventory)["blockers"]
        self.assertIn("UNPINNED_DIRECT_REQUIREMENTS", blockers)
        self.assertIn("DIRECT_URL_HASH_SELECTION_REQUIRED", blockers)
        self.assertIn("EXTERNAL_INDEX_OR_SOURCE_BUILD_REVIEW_REQUIRED:onnxruntime-gpu", blockers)
        self.assertIn("EXTERNAL_INDEX_OR_SOURCE_BUILD_REVIEW_REQUIRED:insightface", blockers)

    def test_malformed_objects_fail_closed(self):
        for bad in (None, [], True, "x"):
            self.assertFalse(audit(bad, self.inventory)["inventory_valid"])
            self.assertFalse(audit(self.plan, bad)["inventory_valid"])
        for field in ("requirements", "exact_requirement_metadata"):
            bad = copy.deepcopy(self.inventory); bad[field] = [None]
            self.assertFalse(audit(self.plan, bad)["inventory_valid"])

if __name__ == "__main__":
    unittest.main()
