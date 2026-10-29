import json
from pathlib import Path
import shutil
import tempfile
import unittest
from lock_check import validate

ROOT = Path(__file__).parent
class LockTests(unittest.TestCase):
    def test_complete_pins_are_not_runtime_acceptance_or_authorization(self):
        result = validate(ROOT)
        self.assertTrue(result["lock_inputs_valid"])
        self.assertEqual(result["runtime_packages"], 329)
        self.assertEqual(result["system_packages"], 307)
        self.assertFalse(result["environment_ready"])
        self.assertFalse(result["deployment_authorized"])
        self.assertIn("LEGAL_REVIEW_DIFFQ_NC", result["remaining_gates"])

    def test_tampered_lock_is_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d)
            for name in ["environment-plan.json", "requirements-cu128.lock", "python-artifacts.lock.json", "system-packages.lock.json", "python-runtime.lock.json", "build-requirements.lock"]: shutil.copyfile(ROOT / name, target / name)
            with (target / "requirements-cu128.lock").open("a") as f: f.write("# changed\n")
            self.assertFalse(validate(target)["lock_inputs_valid"])

    def test_explicit_cuda12_override_is_not_silently_upstream(self):
        plan = json.loads((ROOT / "environment-plan.json").read_text())
        self.assertEqual(plan["reviewed_input_deviation"]["candidate"], "1.22.0 (PyPI CUDA-12/cuDNN-9 line)")
        self.assertIsNone(plan["built_image_digest"])
        self.assertFalse(plan["private_builder"]["host_or_bridge_dependencies_modified"])

if __name__ == "__main__": unittest.main()
