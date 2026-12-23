import json
from pathlib import Path
import tempfile
import unittest
from inspect_existing import inspect

class InspectionTests(unittest.TestCase):
    def test_redacts_credentials_and_never_imports_or_modifies_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); (root / "config.toml").write_text('[app]\napi_key="private-test-key"\nllm_provider="configured-provider"\nendpoint="https://user:secret@example.invalid/p?token=secret"\nupload_post_auto_upload=false\n')
            (root / "main.py").write_text('raise RuntimeError("must not execute")\n'); before = {p.name:p.read_bytes() for p in root.iterdir()}; result = inspect(root)
            self.assertEqual(result["safe_configuration"]["app.llm_provider"], "configured-provider")
            self.assertTrue(result["credential_presence"]["app.api_key"])
            self.assertNotIn("private-test-key", json.dumps(result)); self.assertNotIn("user:secret", json.dumps(result)); self.assertNotIn("token=secret", json.dumps(result))
            self.assertEqual(before, {p.name:p.read_bytes() for p in root.iterdir()}); self.assertFalse(result["job_started"])

    def test_missing_config_is_not_claimed_configured(self):
        with tempfile.TemporaryDirectory() as directory:
            result = inspect(directory); self.assertIn("configuration_status", result); self.assertEqual(result["credential_presence"], {})

    def test_refuses_symlink_outside_approved_root(self):
        with tempfile.TemporaryDirectory() as directory:
            parent=Path(directory); root=parent / "install"; root.mkdir(); secret=parent / "outside.toml"; secret.write_text("secret")
            (root / "config.toml").symlink_to(secret)
            with self.assertRaises(ValueError): inspect(root)

if __name__ == "__main__": unittest.main()
