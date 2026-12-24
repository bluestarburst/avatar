"""Run the actual ACP launcher against an isolated Avatar loopback catalog."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).parents[1] / "src-tauri/src/t3_acp.py"


def load_launcher():
    spec = importlib.util.spec_from_file_location("t3_acp_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


launcher = load_launcher()


class EnrolledOpenCode(unittest.TestCase):
    def test_hermes_uses_module_entrypoint(self):
        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ"), patch.object(sys, "argv", []), patch("runpy.run_module") as run:
            launcher.main("hermes", Path(root), "", False)
            run.assert_called_once_with("acp_adapter", run_name="__main__", alter_sys=True)

    def test_discovers_shared_models_and_rejects_offline_host(self):
        with tempfile.TemporaryDirectory() as root, patch("http.client.HTTPConnection") as http:
            home = Path(root) / "hermes/home"
            config = dict(deviceId="paired", port=18001, token="only-for-loopback")
            (Path(root) / "inference-client.json").write_text(json.dumps(config))
            response = http.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = json.dumps({"data": [
                {"id": "a", "context_length": 65536}, {"id": "b"}
            ]}).encode()
            url, _, models = launcher.opencode_provider(home)
            http.assert_called_once_with("127.0.0.1", 18001, timeout=30)
            http.return_value.request.assert_called_once_with(
                "GET", "/v1/models", headers={"Authorization": "Bearer only-for-loopback"})
            self.assertEqual(url, "http://127.0.0.1:18001/v1")
            self.assertEqual(list(models), ["a", "b"])
            self.assertEqual(models["a"]["limit"]["context"], 65536)
            response.status = 502
            response.read.return_value = json.dumps({
                "error": {"message": "No OpenRTC route for Assistant device paired."}
            }).encode()
            with self.assertRaisesRegex(RuntimeError, "unavailable.*No OpenRTC route"):
                launcher.opencode_provider(home)
            response.status = 200
            response.read.return_value = b'{"data":[]}'
            with self.assertRaisesRegex(RuntimeError, "No models"):
                launcher.opencode_provider(home)

    def test_local_model_skips_stale_default_for_reachable_avatar_llama(self):
        config = {
            "model": {
                "default": "stale-model",
                "provider": "llamacpp",
                "base_url": "http://127.0.0.1:64904/v1",
            },
            "providers": {
                "avatar-llama": {
                    "base_url": "http://127.0.0.1:18480/v1",
                    "model": "Qwen4-live",
                }
            },
        }
        hermes_cli = types.ModuleType("hermes_cli")
        hermes_cli_config = types.ModuleType("hermes_cli.config")
        hermes_cli_config.load_config = lambda: config
        module = load_launcher()
        module.catalog_reachable = (
            lambda url, name, api_key="local", timeout=2: url.endswith(":18480/v1")
        )
        with tempfile.TemporaryDirectory() as root, \
                patch.dict(sys.modules, {"hermes_cli": hermes_cli, "hermes_cli.config": hermes_cli_config}):
            home = Path(root) / "hermes/home"
            home.mkdir(parents=True)
            url, name = module.local_model(home)
            self.assertEqual(url, "http://127.0.0.1:18480/v1")
            self.assertEqual(name, "Qwen4-live")
            self.assertEqual(
                module.opencode_provider(home),
                ("http://127.0.0.1:18480/v1", "local", {"Qwen4-live": {"name": "Qwen4-live"}}),
            )

    def test_local_endpoint_must_serve_the_selected_model(self):
        self.assertIsNone(launcher.loopback_url("http://localhost:invalid/v1"))
        with patch("http.client.HTTPConnection") as http:
            response = http.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"data":[{"id":"current"}]}'
            url = "http://127.0.0.1:18480/v1"
            self.assertFalse(launcher.catalog_reachable(url, "stale"))
            self.assertTrue(launcher.catalog_reachable(url, "current"))

    def test_provider_candidates_prefer_configured_then_avatar_llama(self):
        candidates = launcher.provider_candidates({
            "model": {"default": "primary", "base_url": "http://127.0.0.1:1/v1"},
            "providers": {
                "avatar-llama": {"base_url": "http://127.0.0.1:2/v1", "model": "avatar"},
                "ollama": {"base_url": "http://127.0.0.1:3/v1", "model": "ollama"},
            },
        })
        self.assertEqual(candidates, [
            ("http://127.0.0.1:1/v1", "primary"),
            ("http://127.0.0.1:2/v1", "avatar"),
            ("http://127.0.0.1:3/v1", "ollama"),
        ])

    def test_pi_installs_while_the_model_loads_and_its_launch_waits(self):
        module = load_launcher()
        config = {"model": {"default": "m", "base_url": "http://127.0.0.1:1/v1"}}
        hermes_cli_config = types.ModuleType("hermes_cli.config")
        hermes_cli_config.load_config = lambda: config
        answers = iter([False, False, True])
        installs = []

        def install(command, cwd=None, **_):
            installs.append(command)
            if cwd:
                (Path(cwd) / "node_modules").mkdir()

        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ"), \
                patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.config": hermes_cli_config}), \
                patch.object(module, "catalog_reachable", side_effect=lambda *_: next(answers)) as reachable, \
                patch.object(module.time, "sleep"), patch.object(module.subprocess, "run", side_effect=install), \
                patch.object(module.subprocess, "call", return_value=0), patch.object(module.os, "execvp", side_effect=SystemExit):
            home = Path(root) / "hermes/home"
            home.mkdir(parents=True)
            module.main("pi", home, "uv", True)
            self.assertEqual(len(installs), 2)
            reachable.assert_not_called()
            with self.assertRaises(SystemExit):
                module.main("pi", home, "uv", False)
            self.assertEqual(reachable.call_count, 3)
            models = json.loads((home.parent / "t3-acp/pi-agent/models.json").read_text())
            self.assertEqual(models["providers"]["avatar"]["baseUrl"], "http://127.0.0.1:1/v1")


if __name__ == "__main__":
    unittest.main()
