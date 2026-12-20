import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "scheduled_smoke", Path(__file__).parents[1] / "hermes-scheduled-job-smoke.py")
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class InstalledModelPrerequisiteTests(unittest.TestCase):
    def inventory(self, models):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"models": models}).encode()
        return response

    def test_installed_default_is_accepted_without_pulling(self):
        with patch.object(smoke.urllib.request, "urlopen", return_value=self.inventory([
                {"name": "qwen3.5:0.8b"}])) as request:
            smoke.require_installed_model("qwen3.5:0.8b")
        request.assert_called_once_with("http://127.0.0.1:11434/api/tags", timeout=10)

    def test_explicit_installed_model_field_is_accepted(self):
        with patch.object(smoke.urllib.request, "urlopen", return_value=self.inventory([
                {"model": "granite4:3b"}])):
            smoke.require_installed_model("granite4:3b")

    def test_missing_model_refuses_execution(self):
        with patch.object(smoke.urllib.request, "urlopen", return_value=self.inventory([
                {"name": "unrelated:30b"}])):
            with self.assertRaisesRegex(RuntimeError, "not already installed.*will not pull"):
                smoke.require_installed_model("qwen3.5:0.8b")


if __name__ == "__main__":
    unittest.main()
