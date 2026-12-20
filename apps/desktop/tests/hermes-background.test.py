"""Exercise the actual scripts Hermes receives without invoking a model."""
import contextlib
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src-tauri" / "src"))
import hermes_companion as companion


class BackgroundTests(unittest.TestCase):
    def gate(self, profile, replies):
        output = io.StringIO()
        def run(args, **kwargs):
            return SimpleNamespace(returncode=0, stdout=json.dumps(next(replies)))
        with patch("shutil.which", return_value="avatar"), patch("subprocess.run", side_effect=run) as calls:
            with contextlib.redirect_stdout(output), contextlib.suppress(SystemExit):
                exec(companion.background_gate_source(profile, 300), {})
        return output.getvalue(), calls

    def test_refusal_skips_model_without_reading_history(self):
        for profile in ("curiosity", "personality"):
            for value in (None, {}, {"admitted": False}):
                output, calls = self.gate(profile, iter([value]))
                self.assertEqual(json.loads(output), {"wakeAgent": False})
                self.assertEqual(calls.call_count, 1)

    def test_empty_review_releases_claim_and_prints_only_skip(self):
        output, calls = self.gate("personality", iter([{"admitted": True, "runId": "r1"}, {"messages":[]}, {}]))
        self.assertEqual(json.loads(output), {"wakeAgent": False})
        self.assertEqual(calls.call_args.args[0][-3:], ["release", "personality", "r1"])

    def test_submit_and_release_use_the_admitted_run(self):
        output, _ = self.gate("curiosity", iter([{"admitted": True, "runId": "run-a"}, {}]))
        self.assertIn("run-a", output)
        plugin = {}
        exec(companion.BACKGROUND_PLUGIN_SOURCE, plugin)
        ctl = plugin["_ctl"] = Mock(return_value={"ok": True})
        plugin["discovery_handler"]({"runId": "run-a", "topic": "Stars"})
        self.assertEqual(json.loads(ctl.call_args_list[0].args[-1])["runId"], "run-a")
        ctl.assert_called_with("activity", "release", "curiosity", "run-a")
        ctl.reset_mock()
        ctl.return_value = {"error": "expired"}
        plugin["propose_handler"]({"runId": "old"})
        self.assertEqual(ctl.call_count, 1)

    def test_isolated_tools_and_delivery(self):
        for profile, expected in (("curiosity", {"avatar_interests_read", "avatar_discovery_record"}),
                                  ("personality", {"avatar_personality_propose"}), ("other", set())):
            plugin = {}
            exec(companion.BACKGROUND_PLUGIN_SOURCE, plugin)
            plugin["_profile"] = lambda: profile
            ctx = Mock()
            plugin["register"](ctx)
            self.assertEqual({c.kwargs["name"] for c in ctx.register_tool.call_args_list}, expected)
            if expected:
                job = companion.background_job_fields(profile, 180)
                self.assertEqual(job["deliver"], "local")
                self.assertFalse(job["catch_up"])
                self.assertEqual("web" in job["enabled_toolsets"], profile == "curiosity")
                self.assertIn(companion.STATUS_TOOLSET, job["enabled_toolsets"])


if __name__ == "__main__":
    unittest.main()
