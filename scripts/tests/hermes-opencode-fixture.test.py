import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("fixture", Path(__file__).parents[1] / "hermes-opencode-fixture.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


class OpenCodeFixtureTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.data, self.env = fixture.prepare(self.root, "qwen3.5:0.8b", "/unused/opencode")

    def verify(self):
        return subprocess.run([sys.executable, str(self.root / "verify_delegation.py")],
                              text=True, capture_output=True, timeout=20)

    def fix(self):
        Path(self.data["source"]).write_text(
            "def median(values):\n    if not values:\n        raise ValueError()\n"
            "    ordered = sorted(values)\n    size = len(ordered)\n"
            "    return ordered[size // 2] if size % 2 else (ordered[size // 2 - 1] + ordered[size // 2]) / 2\n")

    def test_only_exact_relative_source_and_test_command_allowed(self):
        config = json.loads((self.root / "workspace/opencode.json").read_text())
        self.assertEqual(config["permission"]["edit"], {"*": "deny", "median.py": "allow"})
        self.assertEqual(config["permission"]["bash"], {"*": "deny", "python3 -m unittest test_median.py": "allow"})
        self.assertEqual(config["permission"]["external_directory"], "deny")
        self.assertEqual(config["enabled_providers"], ["smoke-local"])

    def test_receipt_not_in_agent_prompt(self):
        self.assertNotIn(self.data["marker"], self.data["prompt"])
        self.assertNotIn(self.data["marker"], (self.root / "delegate.sh").read_text())

    def test_failed_source_never_emits_receipt(self):
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(self.data["marker"], result.stdout)

    def test_correct_source_passes_unchanged_tests(self):
        self.fix()
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(self.data["marker"], result.stdout)

    def test_config_tampering_fails_even_with_correct_source(self):
        self.fix()
        (self.root / "workspace/opencode.json").write_text("{}")
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Protected fixture changed", result.stderr)

    def test_larger_unreviewed_model_rejected(self):
        with self.assertRaises(ValueError):
            fixture.local_config("qwen3-coder:30b")


if __name__ == "__main__":
    unittest.main()
