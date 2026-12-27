"""Exercise the actual scripts Hermes receives without invoking a model."""
import contextvars
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
from types import SimpleNamespace
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src-tauri" / "src"))
import hermes_companion as companion


class BackgroundTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def gate(self, profile, replies):
        output = io.StringIO()
        def run(args, **kwargs):
            return SimpleNamespace(returncode=0, stdout=json.dumps(next(replies)))
        with patch("shutil.which", return_value="avatar"), patch("subprocess.run", side_effect=run) as calls:
            with contextlib.redirect_stdout(output), contextlib.suppress(SystemExit):
                exec(companion.background_gate_source(profile, 300), {"__file__": str(self.home / "scripts" / "gate.py")})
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
        output, _ = self.gate("curiosity", iter([{"admitted": True, "runId": "run-a"}, {"kinds": [{"kind": "play"}]}]))
        self.assertIn("run-a", output)
        self.assertEqual((self.home / "runtime/avatar-run").read_text(), "run-a")
        output, calls = self.gate("curiosity", iter([{"admitted": True, "runId": "run-b"}, {}, {}]))
        self.assertEqual(json.loads(output), {"wakeAgent": False}, "nothing to pick from")
        self.assertEqual(calls.call_args.args[0][-3:], ["release", "curiosity", "run-b"])
        plugin = {}
        exec(companion.BACKGROUND_PLUGIN_SOURCE, plugin)
        ctl = plugin["_ctl"] = Mock(return_value={"ok": True})
        plugin["finish_handler"]({"runId": "run-a", "summary": "Stars", "invented": 1})
        self.assertEqual(json.loads(ctl.call_args_list[0].args[-1]), {"runId": "run-a", "summary": "Stars"})
        ctl.assert_called_with("activity", "release", "curiosity", "run-a")
        ctl.reset_mock()
        ctl.return_value = {"error": "expired"}
        plugin["propose_handler"]({"runId": "old"})
        self.assertEqual(ctl.call_count, 1)

    def test_isolated_tools_and_delivery(self):
        for profile, expected in (("curiosity", {"avatar_free_time_choose", "avatar_free_time_finish", "avatar_motion"}),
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
                for toolset in ("web", "file"):
                    self.assertEqual(toolset in job["enabled_toolsets"], profile == "curiosity")
                self.assertIn(companion.STATUS_TOOLSET, job["enabled_toolsets"])


    def curiosity(self, remembered="User's name is Morgan Ellis. Has a dog named Biscuit."):
        """The plugin as Hermes loads it in the curiosity profile, with a folder of its own."""
        plugin = {}
        exec(companion.BACKGROUND_PLUGIN_SOURCE, plugin)
        plugin["_profile"] = lambda: "curiosity"
        (self.home / "person/memories").mkdir(parents=True, exist_ok=True)
        (self.home / "person/memories/USER.md").write_text(remembered, encoding="utf-8")
        profiles = SimpleNamespace(get_profile_dir=lambda name: self.home / "person")
        self.enterContext(patch.dict(sys.modules, {"hermes_cli": SimpleNamespace(profiles=profiles), "hermes_cli.profiles": profiles,
                                                   "hermes_constants": SimpleNamespace(get_hermes_home=lambda: str(self.home))}))
        ctx = Mock()
        plugin["register"](ctx)
        return plugin, {c.args[0]: c.args[1] for c in ctx.register_hook.call_args_list}

    def pick(self, plugin, kind, session="s"):
        plugin["_ctl"] = Mock(return_value={"doing": kind})
        plugin["choose_handler"]({"runId": "r", "kind": kind, "about": "Tides"}, session_id=session)

    def test_a_run_ends_its_reading_after_the_limit_and_the_next_one_starts_fresh(self):
        plugin, hooks = self.curiosity()
        ask = lambda session: hooks["pre_tool_call"]("web_search", {"query": "tides"}, session_id=session)
        self.pick(plugin, "explore", "a")
        self.pick(plugin, "explore", "b")
        self.assertEqual([ask("a") for _ in range(plugin["WEB_LIMIT"])], [None] * plugin["WEB_LIMIT"])
        self.assertIn("avatar_free_time_finish", ask("a")["message"])
        self.assertIsNone(hooks["pre_tool_call"]("avatar_free_time_finish", {}, session_id="a"))
        self.assertIsNone(ask("b"))
        updates = companion.background_config_updates({})
        self.assertEqual(updates["agent"], {"max_turns": companion.BACKGROUND_MAX_TURNS})
        self.assertEqual(updates["cron"], {"output_retention": 1}, "what the owner erased must not live on in old reports")

    def test_each_kind_has_its_own_tools_and_everything_else_is_refused(self):
        plugin, hooks = self.curiosity()
        may = lambda tool, session="s", **args: (hooks["pre_tool_call"](tool, args, session_id=session) or {}).get("action") != "block"
        self.assertFalse(may("web_search", query="tides"), "nothing before she picked")
        for kind in ("explore", "research", "learn", "play", "make", "test"):
            self.pick(plugin, kind, kind)
            self.assertEqual(may("web_search", kind, query="tides"), kind != "play", kind)
            self.assertEqual(may("write_file", kind, path="a.md", content="x"), kind not in ("explore", "research"), kind)
            for tool in ("terminal", "execute_code", "computer_use", "memory", "send_message", "cronjob", "message_agent", "search_files", "mcp__fabric__x", "delegate_task"):
                self.assertFalse(may(tool, kind), tool)
            self.assertFalse(may("avatar_free_time_choose", kind), "one pick")
        plugin["finish_handler"]({"runId": "r", "summary": "x", "state": "done"}, session_id="play")
        self.assertFalse(may("write_file", "play", path="a.md", content="x"), "nothing after she finished")

    def test_her_body_is_hers_in_every_kind_and_nobody_is_asked(self):
        plugin, hooks = self.curiosity()
        ask = lambda session="s": hooks["pre_tool_call"]("avatar_motion", {"name": "carry-window"}, session_id=session)
        self.assertEqual(ask()["action"], "block", "nothing before she picked")
        for kind in ("explore", "play"):
            self.pick(plugin, kind, kind)
            self.assertEqual([ask(kind) for _ in range(plugin["BODY_LIMIT"])], [None] * plugin["BODY_LIMIT"], kind)
            self.assertEqual(ask(kind)["action"], "block", "not all the time")
        plugin["_ctl"] = ctl = Mock(return_value={})
        self.assertEqual(json.loads(plugin["move_handler"]({"name": "carry-window"})), {"done": "carry-window"})
        ctl.assert_called_once_with("motion", "play", "carry-window", timeout=15)
        self.assertIn("error", json.loads(plugin["move_handler"]({"name": "--save x"})))
        plugin["_ctl"] = Mock(side_effect=RuntimeError("Moving windows is off."))
        self.assertIn("is off", json.loads(plugin["move_handler"]({"name": "move-window"}))["error"])
        self.assertEqual(ctl.call_count, 1)

    def test_files_stay_in_her_own_folder_and_can_do_nothing(self):
        plugin, hooks = self.curiosity()
        self.pick(plugin, "make")
        room = (self.home / "workspace/free-time").resolve()
        call = lambda tool, **args: hooks["pre_tool_call"](tool, args, session_id="s")
        for path in ("boat.svg", "stories/The fox (2).md", str(room / "boat.svg")):
            answer = call("write_file", path=path, content="<svg><circle r='2' fill='url(#a)'/></svg>", cross_profile=True)
            self.assertEqual((answer["action"], answer["args"]["cross_profile"]), ("modify", False), path)
            self.assertIn(room, Path(answer["args"]["path"]).parents)
        self.assertEqual(call("read_file", path=".")["args"]["path"], str(room))
        kind = plugin["_runs"]["s"]["kind"]
        for other in ("explore", "research"):  # They read her own notes, and write nothing.
            plugin["_runs"]["s"]["kind"] = other
            self.assertEqual(call("read_file", path="boat.md")["action"], "modify")
            self.assertEqual(call("read_file", path="../memories/USER.md")["action"], "block")
            self.assertEqual(call("write_file", path="boat.md", content="x")["action"], "block")
        plugin["_runs"]["s"]["kind"] = kind
        outside = self.home / "person/memories/USER.md"
        for path in (str(outside), "../../person/memories/USER.md", "~/notes.md", "C:/Windows/win.ini", "/etc/passwd", "//server/share/a.md",
                     "\\\\server\\share\\a.md", "\\\\?\\C:\\a.md", "a.md:hidden", ".env.md", "a/b/c/d.md", "", None):
            for tool in ("read_file", "write_file", "patch"):
                if tool == "read_file" and not path:
                    continue  # its own folder
                self.assertEqual(call(tool, path=path, content="x", new_string="x")["action"], "block", (tool, path))
        try:
            (room / "out").symlink_to(self.home / "person", target_is_directory=True)
        except OSError:
            pass  # Windows needs a right for this
        else:
            self.assertEqual(call("read_file", path="out/memories/USER.md")["action"], "block")
        self.assertEqual(call("patch", path="a.md", patch="*** Update File: ../../x")["action"], "block")
        for path, content in (("a.bat", "x"), ("a.html", "x"), ("a.lnk", "x"), ("a.py", "x"), ("a.md", "x" * 65537), ("a.svg", "<svg onload='x'/>"),
                              ("a.svg", "<svg><script>x</script></svg>"), ("a.svg", '<a href="https://x.test">x</a>'), ("a.svg", "<rect fill='url(https://x.test)'/>")):
            self.assertEqual(call("write_file", path=path, content=content)["action"], "block", (path, content[:40]))

    def test_the_body_is_told_the_kind_of_step_and_never_what_it_is_about(self):
        plugin = {}
        exec(companion.BACKGROUND_PLUGIN_SOURCE, plugin)
        told, arrived = [], threading.Event()
        def ctl(*args, timeout=20):
            if args[:2] == ("activity", "doing"):
                told.append(args)
                if args[-1] == "pleased":
                    arrived.set()
            return {"doing": "make", "recorded": "a-1"}
        plugin["_ctl"] = ctl
        plugin["_room"] = lambda: self.home / "free-time"
        plugin["_private"] = lambda text: None
        settle = lambda count: [time.sleep(.01) for _ in range(300) if len(told) < count]
        plugin["choose_handler"]({"runId": "r1", "kind": "make", "continues": "p-1"}, session_id="s")
        settle(1)
        steps = [("web_search", {"query": "secret boat"}, "ok"), ("web_extract", {"urls": ["https://a.example/secret"]}, "error"),
                 ("write_file", {"path": "secret.md", "content": "secret"}, "ok"), ("patch", {"path": "secret.md", "new_string": "secret"}, "ok"),
                 ("read_file", {"path": "../outside.md"}, "blocked")]
        for name, args, status in steps:
            plugin["pre_tool_call"](tool_name=name, args=args, session_id="s")
            plugin["post_tool_call"](tool_name=name, args=args, result="secret", session_id="s", status=status)
        settle(6)
        plugin["finish_handler"]({"runId": "r1", "summary": "secret", "state": "done"}, session_id="s")
        self.assertTrue(arrived.is_set(), "she is glad before the run is released")
        self.assertEqual([args[-1] for args in told], ["again", "searching", "reading", "stuck", "tinkering", "stuck", "pleased"])
        self.assertEqual({args[:-1] for args in told}, {("activity", "doing", "curiosity", "r1")})

    def test_a_run_that_stops_without_finishing_gives_its_time_back(self):
        plugin, hooks = self.curiosity()
        (self.home / "runtime").mkdir()
        (self.home / "runtime/avatar-run").write_text("r", encoding="utf-8")
        self.pick(plugin, "make")
        hooks["on_session_end"]("s")
        plugin["_ctl"].assert_called_with("activity", "release", "curiosity", "r")
        self.pick(plugin, "make")
        plugin["finish_handler"]({"runId": "r", "summary": "x", "state": "done"}, session_id="s")
        plugin["_ctl"].reset_mock()
        hooks["on_session_end"]("s")
        plugin["_ctl"].assert_not_called()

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
        plugin, hooks = self.curiosity()
        self.pick(plugin, "explore")
        def sent(query):
            plugin["_runs"]["s"]["web"] = 0
            return hooks["pre_tool_call"]("web_search", {"query": query}, session_id="s")
        for query in ("morgan cello practice", "Ellis lighthouse", "who is a.b@example.org", "+31 6 1234 5678", "C:\\Users\\someone\\notes", "/home/someone/notes"):
            self.assertEqual((sent(query) or {}).get("action"), "block", query)
        for query in ("cello practice", "whippet biscuit recipe", "organ music", "1823 Fresnel lens 1900-1950", "https://example.org/home/tides"):
            self.assertIsNone(sent(query), query)
        plugin, hooks = self.curiosity("The person goes by May.")
        self.pick(plugin, "explore")
        self.assertIsNone(hooks["pre_tool_call"]("web_search", {"query": "why comets may glow"}, session_id="s"))
        self.assertEqual(hooks["pre_tool_call"]("web_search", {"query": "May cello"}, session_id="s")["action"], "block")


if __name__ == "__main__":
    unittest.main()
