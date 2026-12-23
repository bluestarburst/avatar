"""Exercise the actual scripts Hermes receives without invoking a model."""
import contextvars
import contextlib
import io
import json
from pathlib import Path
import sys
import threading
import time
import types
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


    def curiosity(self, remembered="User's name is Morgan Ellis. Has a dog named Biscuit."):
        plugin = {}
        exec(companion.BACKGROUND_PLUGIN_SOURCE, plugin)
        plugin["_profile"] = lambda: "curiosity"
        plugin["_names"].__globals__["Path"] = Mock(return_value=Mock(__truediv__=lambda *_: FakeFile(remembered)))
        profiles = SimpleNamespace(get_profile_dir=lambda name: name)
        self.enterContext(patch.dict(sys.modules, {"hermes_cli": SimpleNamespace(profiles=profiles), "hermes_cli.profiles": profiles}))
        ctx = Mock()
        plugin["register"](ctx)
        return plugin, {c.args[0]: c.args[1] for c in ctx.register_hook.call_args_list}

    def test_a_run_ends_its_reading_after_the_limit_and_the_next_one_starts_fresh(self):
        plugin, hooks = self.curiosity()
        ask = lambda session: hooks["pre_tool_call"]("web_search", {"query": "tides"}, session_id=session)
        self.assertEqual([ask("a") for _ in range(plugin["WEB_LIMIT"])], [None] * plugin["WEB_LIMIT"])
        self.assertIn("avatar_discovery_record", ask("a")["message"])
        self.assertIsNone(hooks["pre_tool_call"]("avatar_discovery_record", {}, session_id="a"))
        self.assertIsNone(ask("b"))
        hooks["on_session_end"]("a")
        self.assertIsNone(ask("a"))
        self.assertEqual(companion.background_config_updates({})["agent"], {"max_turns": companion.BACKGROUND_MAX_TURNS})

    def test_a_cancelled_run_interrupts_its_agent_at_once_and_a_finished_one_is_left_alone(self):
        namespace = {"__name__": "assistant_background_plugin"}
        exec(companion.BACKGROUND_PLUGIN_SOURCE, namespace)
        namespace["STOP_CHECK_SECONDS"] = .01
        cancelled, interrupted, agent = threading.Event(), threading.Event(), Mock()
        agent.interrupt.side_effect = lambda *a, **k: interrupted.set()

        def _run_agent_with_watchdog(agent, prompt, job, job_id, job_name, task_id, cancel_event, worker_state=None):
            return interrupted.wait(5) if cancel_event.is_set() else prompt
        module = types.ModuleType("cron.scheduler")
        module._run_agent_with_watchdog = _run_agent_with_watchdog
        package = types.ModuleType("cron")
        package.scheduler = module
        with patch.dict(sys.modules, {"cron": package, "cron.scheduler": module}):
            namespace["stop_sooner"]()
            once = module._run_agent_with_watchdog
            namespace["stop_sooner"]()
        self.assertIs(module._run_agent_with_watchdog, once, "wrapped once")
        self.assertEqual(once(agent, "p", {}, "j", "n", "t", cancelled, worker_state={}), "p")
        cancelled.set()
        time.sleep(.05)
        agent.interrupt.assert_not_called()
        self.assertTrue(once(agent, "p", {}, "j", "n", "t", cancelled))
        agent.interrupt.assert_called_once()

        # Hermes keeps the running profile in a context variable, and the cancel is only visible there.
        home = contextvars.ContextVar("home", default="main")
        agent.interrupt.reset_mock()
        interrupted.clear()
        home.set("curiosity")
        in_profile = types.SimpleNamespace(is_set=lambda: home.get() == "curiosity")
        once(agent, "p", {}, "j", "n", "t", in_profile)
        agent.interrupt.assert_called_once()

    def test_nothing_about_the_person_goes_to_the_web(self):
        _, hooks = self.curiosity()
        sent = lambda query: hooks["pre_tool_call"]("web_search", {"query": query}, session_id=query)
        for query in ("morgan cello practice", "Ellis lighthouse", "who is a.b@example.org", "+31 6 1234 5678"):
            self.assertEqual(sent(query)["action"], "block", query)
        for query in ("cello practice", "whippet biscuit recipe", "organ music", "1823 Fresnel lens 1900-1950"):
            self.assertIsNone(sent(query), query)
        _, hooks = self.curiosity("The person goes by May.")
        self.assertIsNone(hooks["pre_tool_call"]("web_search", {"query": "why comets may glow"}, session_id="x"))
        self.assertEqual(hooks["pre_tool_call"]("web_search", {"query": "May cello"}, session_id="x")["action"], "block")


class FakeFile:
    def __init__(self, text):
        self.text = text

    def __truediv__(self, _):
        return self

    def read_text(self, encoding=None):
        return self.text


if __name__ == "__main__":
    unittest.main()
