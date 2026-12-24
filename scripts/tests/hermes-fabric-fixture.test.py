import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("fixture", Path(__file__).parents[1] / "lib/hermes_fabric_smoke.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class FabricFixtureGuards(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        venv = self.root / "venv/bin"
        venv.mkdir(parents=True)
        self.python = venv / "python"
        self.python.symlink_to(sys.executable)
        self.fixture = module.FabricFixture(self.root, self.python, Path(sys.executable))

    def test_venv_launcher_survives_without_dereferencing(self):
        config = json.loads(self.fixture.config.read_text())
        self.assertEqual(config["executable"], str(self.python))
        self.assertNotEqual(config["executable"], str(self.python.resolve()))

    def test_owner_only_config_and_no_inherited_secrets(self):
        if os.name != "nt":  # Windows has no owner-only mode bits.
            self.assertEqual(self.fixture.config.stat().st_mode & 0o777, 0o600)
            self.assertEqual(self.fixture.secret_dir.stat().st_mode & 0o777, 0o700)
        self.assertEqual(set(self.fixture.env), {"PATH", "HOME", "FABRIC_MANAGED_SECRET_DIR", "FABRIC_SIGNING_KEY_REF", "FABRIC_DATABASE"})
        self.assertEqual(self.fixture.mcp_server()["args"][:2], ["mcp", "--daemon-address"])

    def test_descriptor_must_belong_to_the_one_read_only_provider(self):
        descriptor = {"stableId": "add_proof", "descriptorDigest": "digest", "title": "add_proof",
                      "risk": "read_only", "provenance": {"sourceId": "assistant.smoke"}}
        self.fixture.preflight = {"structuredContent": {"items": [descriptor]}}
        self.assertEqual(self.fixture.tool_descriptor(), descriptor)
        descriptor["risk"] = "high"
        with self.assertRaises(RuntimeError):
            self.fixture.tool_descriptor()
        descriptor["risk"] = "read_only"
        descriptor["provenance"]["sourceId"] = "other-provider"
        with self.assertRaises(RuntimeError):
            self.fixture.tool_descriptor()

    def test_duplicate_or_incomplete_descriptor_rejected(self):
        descriptor = {"stableId": "add_proof", "descriptorDigest": "digest", "title": "add_proof",
                      "risk": "read_only", "provenance": {"sourceId": "assistant.smoke"}}
        self.fixture.preflight = {"structuredContent": {"items": [descriptor, descriptor]}}
        with self.assertRaises(RuntimeError):
            self.fixture.tool_descriptor()
        self.fixture.preflight["structuredContent"]["items"] = [descriptor]
        descriptor.pop("descriptorDigest")
        with self.assertRaises(RuntimeError):
            self.fixture.tool_descriptor()

    def test_unstarted_fixture_cleanup_is_idempotent(self):
        first = self.fixture.close()
        self.assertEqual(first, {"daemonReaped": True, "remainingOwnedGroupPids": []})
        self.assertIs(self.fixture.close(), first)


if __name__ == "__main__":
    unittest.main()
