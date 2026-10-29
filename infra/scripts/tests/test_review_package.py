import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("review_verifier", Path(__file__).parents[1] / "verify-review-package.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ReviewVerificationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.root = Path(self.temp.name)
        self.archive = self.root / "review.zip"
        self.source = b"source bytes\n"; (self.root / "source.ts").write_bytes(self.source)
        source_manifest = json.dumps({"source.ts": module.sha(self.source)}).encode()
        self.payload = {"source-manifest.json": source_manifest, "candidate.patch": b"patch", "m0-only.patch": b"m0", "log.txt": b"passed"}
        review = {"candidate_id": "worktree-sha256:" + module.sha(source_manifest), "patch_sha256": {"candidate.patch": module.sha(b"patch"), "m0-only.patch": module.sha(b"m0")}}
        self.payload["review-manifest.json"] = json.dumps(review).encode()
        self.payload["preservation.json"] = json.dumps({"protected_files": [{"path": "source.ts", "before_sha256": module.sha(self.source), "after_sha256": module.sha(self.source)}]}).encode()

    def tearDown(self):
        self.temp.cleanup()

    def write(self, payload=None):
        payload = self.payload if payload is None else payload
        self.checksums = {name: module.sha(value) for name, value in payload.items()}
        with zipfile.ZipFile(self.archive, "w") as z:
            for name, value in payload.items(): z.writestr(name, value)
            z.writestr("checksums.json", json.dumps(self.checksums))

    def test_verifies_archive_and_live_source_without_accepting_m0(self):
        self.write(); digest = module.sha(self.archive.read_bytes())
        result = module.verify(self.archive, digest, self.root)
        self.assertTrue(result["source_root_verified"])
        self.assertFalse(result["m0_accepted"]); self.assertFalse(result["deployment_authorized"])

    def test_wrong_archive_hash_fails(self):
        self.write()
        with self.assertRaisesRegex(ValueError, "Archive hash mismatch"): module.verify(self.archive, "0" * 64)

    def test_source_drift_fails(self):
        self.write(); (self.root / "source.ts").write_text("changed")
        with self.assertRaisesRegex(ValueError, "Source drift"): module.verify(self.archive, source_root=self.root)

    def test_changed_log_fails_even_when_zip_is_valid(self):
        self.write(); self.payload["log.txt"] = b"tampered"
        with zipfile.ZipFile(self.archive, "w") as z:
            for name, value in self.payload.items(): z.writestr(name, value)
            z.writestr("checksums.json", json.dumps(self.checksums))
        with self.assertRaisesRegex(ValueError, "Entry hash mismatch"): module.verify(self.archive)

    def test_missing_coverage_fails(self):
        self.write()
        with zipfile.ZipFile(self.archive, "a") as z: z.writestr("extra.txt", "unlisted")
        with self.assertRaisesRegex(ValueError, "Checksum coverage mismatch"): module.verify(self.archive)

    def test_traversal_and_absolute_paths_fail(self):
        for name in ("../escape", "/absolute", "a/../b", "a\\b"):
            self.write({**self.payload, name: b"unsafe"})
            with self.assertRaisesRegex(ValueError, "Unsafe"): module.verify(self.archive)

    def test_modified_preservation_claim_fails(self):
        record = json.loads(self.payload["preservation.json"]); record["protected_files"][0]["before_sha256"] = "0" * 64
        self.payload["preservation.json"] = json.dumps(record).encode(); self.write()
        with self.assertRaisesRegex(ValueError, "Preservation mismatch"): module.verify(self.archive)

    def test_modified_candidate_identity_fails(self):
        record = json.loads(self.payload["review-manifest.json"]); record["candidate_id"] = "wrong"
        self.payload["review-manifest.json"] = json.dumps(record).encode(); self.write()
        with self.assertRaisesRegex(ValueError, "Candidate identity mismatch"): module.verify(self.archive)


if __name__ == "__main__":
    unittest.main()
