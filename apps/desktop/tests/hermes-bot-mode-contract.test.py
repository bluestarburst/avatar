"""Hermes Bot Mode contract tests for Conversation (assistant-companion) -> profile workers.

Exercises the installed Hermes runtime (`ASSISTANT_TEST_HERMES_SOURCE`) directly:
1. Proves why an ordinary untitled ACP session receives neither `message_agent` nor the
   teammate roster (reproducing the "I don't have access to Hermes" failure).
2. Proves that a Bot-Mode-managed Hermes home (`ui_meta.hermes-bots`) with a canonical
   `"Bot Chat"` session injects both `message_agent` and the live `@research` profile roster.
"""
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest


SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")


def _write_profile(root: Path, name: str, yaml_text: str) -> Path:
    profile_dir = root / "profiles" / name
    profile_dir.mkdir(parents=True, exist_ok=True)
    (profile_dir / "profile.yaml").write_text(yaml_text, encoding="utf-8")
    (profile_dir / "config.yaml").write_text("model:\n  provider: ollama\n", encoding="utf-8")
    return profile_dir


class HermesBotModeContract(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SOURCE, "ASSISTANT_TEST_HERMES_SOURCE must point to Hermes")
        if SOURCE not in sys.path:
            sys.path.insert(0, SOURCE)

    def test_ordinary_acp_session_lacks_message_agent_while_bot_chat_exposes_research_profile(self):
        from agent.system_prompt import _bot_mode_parts
        from persistence_assembly import open_persistence, profile_scope
        from bots import dm_delivery as bot_mode_dm, roster_probe as bot_mode_probe
        from tools import message_agent_tool as message_agent

        with tempfile.TemporaryDirectory(prefix="assistant-bot-mode-") as tmp:
            root = Path(tmp)
            companion_dir = _write_profile(
                root,
                "assistant-companion",
                (
                    "display_name: Conversation\n"
                    "description: Built-in unremovable conversation coordinator\n"
                    "ui_meta:\n"
                    "  hermes-bots:\n"
                    "    title: Conversation\n"
                ),
            )
            _write_profile(
                root,
                "research",
                (
                    "display_name: Research\n"
                    "description: Deep web and technical research specialist\n"
                    "ui_meta:\n"
                    "  hermes-bots:\n"
                    "    title: Research Bot\n"
                ),
            )

            persistence = open_persistence(profile_scope(home=companion_dir))
            try:
                bot_mode_probe._cached.clear()
                self.assertTrue(bot_mode_probe.is_bot_mode_managed(companion_dir))

                # 1. Ordinary ACP session (what stock acp_adapter/gateway_server.py creates today):
                #    no "Bot Chat" title -> Hermes withholds both message_agent and the roster.
                session_db = SimpleNamespace(db_path=companion_dir / "state.db")
                ordinary_acp_agent = SimpleNamespace(
                    persistence=persistence,
                    _session_db=session_db,
                    _session_title_hint="",
                    _bot_mode_protocol=True,
                    tools=[],
                    valid_tool_names=set(),
                )
                self.assertFalse(message_agent.message_agent_authorized(ordinary_acp_agent))
                self.assertFalse(message_agent.ensure_message_agent_tool(ordinary_acp_agent))
                self.assertEqual(ordinary_acp_agent.tools, [])
                self.assertEqual(_bot_mode_parts(ordinary_acp_agent), [])

                # 2. Canonical Bot Chat session: Hermes injects message_agent + live @research roster.
                bot_mode_probe._cached.clear()
                bot_chat_agent = SimpleNamespace(
                    persistence=persistence,
                    _session_db=session_db,
                    _session_title_hint=bot_mode_probe.BOT_CHAT_TITLE,
                    _bot_mode_protocol=True,
                    tools=[],
                    valid_tool_names=set(),
                )
                self.assertTrue(message_agent.message_agent_authorized(bot_chat_agent))
                self.assertTrue(message_agent.ensure_message_agent_tool(bot_chat_agent))
                tool_names = [t["function"]["name"] for t in bot_chat_agent.tools]
                self.assertIn("message_agent", tool_names)
                self.assertIn("message_agent", bot_chat_agent.valid_tool_names)

                prompt_parts = _bot_mode_parts(bot_chat_agent)
                joined = "\n".join(prompt_parts)
                self.assertIn("## Messaging other agents", joined)
                self.assertIn("`@research`", joined)
                self.assertIn("Deep web and technical research specialist", joined)
            finally:
                persistence.close()

    def test_a_teammate_reply_never_carries_hermes_control_frames_to_its_sender(self):
        import importlib.util
        from agent.prompt_builder import CONTROL_FRAME_OPENERS, format_steer_marker

        native_path = Path(__file__).parents[1] / "src-tauri/src/hermes_native_conversation.py"
        spec = importlib.util.spec_from_file_location("native_control_frames_test", native_path)
        native = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(native)
        plugin = {}
        exec(native.PLUGIN_ENTRY_SOURCE, plugin)
        # The plugin's copy must name every frame this Hermes release trusts.
        self.assertEqual(plugin["CONTROL_FRAME_OPENERS"], CONTROL_FRAME_OPENERS)
        echoed = format_steer_marker("Summarise the sources.") + "\nGot it, I'll research this."
        relabeled = plugin["transform_llm_output"](response_text=echoed, session_id="research")
        self.assertNotIn("[OUT-OF-BAND USER MESSAGE", relabeled)
        self.assertIn("Summarise the sources.", relabeled)
        self.assertIsNone(plugin["transform_llm_output"](response_text="See [1] and [the docs].", session_id="research"))

    def test_native_handoff_transport_accepts_hermes_0235_wake_and_routes_stock_acp_bot_chat(self):
        import importlib.util
        import json
        from unittest.mock import patch
        from hermes_constants import reset_hermes_home_override, set_hermes_home_override
        from bots import dm_delivery as bot_mode_dm, roster_probe as bot_mode_probe
        from tools import message_agent_tool as message_agent
        from tui_gateway import server

        native_path = Path(__file__).parents[1] / "src-tauri/src/hermes_native_conversation.py"
        spec = importlib.util.spec_from_file_location("native_handoff_wake_test", native_path)
        native = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(native)

        with tempfile.TemporaryDirectory(prefix="assistant-handoff-wake-") as tmp:
            root = Path(tmp).resolve()
            companion_dir = _write_profile(
                root,
                "assistant-companion",
                (
                    "display_name: Conversation\n"
                    "ui_meta:\n"
                    "  hermes-bots:\n"
                    "    title: Conversation\n"
                ),
            )
            research_dir = _write_profile(
                root,
                "assistant-researcher",
                (
                    "display_name: Researcher\n"
                    "description: Research specialist\n"
                    "ui_meta:\n"
                    "  hermes-bots:\n"
                    "    title: Researcher\n"
                ),
            )

            token = set_hermes_home_override(root)
            captured = []

            def fake_original(argv, content, label, *, stdin_file, task_id, agent, profile_home=None, author=None, wake="notify"):
                captured.append((label, Path(profile_home).resolve(), wake, content))
                return json.dumps({"status": "queued", "delivery_id": "stock-dm-1", "to": label})

            prev_delivery = bot_mode_dm._start_delivery
            prev_marker = getattr(bot_mode_dm, "_assistant_native_handoff_root", None)
            agent = SimpleNamespace(
                _session_db=SimpleNamespace(db_path=companion_dir / "state.db"),
                _session_title_hint=bot_mode_probe.BOT_CHAT_TITLE,
                _bot_mode_protocol=True,
                _turn_author=None,
            )
            try:
                bot_mode_probe._cached.clear()
                bot_mode_dm._start_delivery = fake_original
                if hasattr(bot_mode_dm, "_assistant_native_handoff_root"):
                    delattr(bot_mode_dm, "_assistant_native_handoff_root")
                with patch.dict(
                    os.environ,
                    {
                        "HERMES_HOME": str(companion_dir),
                        "ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION": "1",
                        "ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION": "1",
                        "ASSISTANT_HERMES_NATIVE_GOALS_VERSION": "1",
                    },
                ):
                    native.install_native_handoff_transport(root)
                    with server._sessions_lock:
                        server._sessions["test-acp-companion"] = {
                            "agent": agent,
                            "running": True,
                            "profile_home": str(companion_dir),
                            "_closing": False,
                            "_finalized": False,
                        }
                    try:
                        # 1. Stock ACP Bot Chat human turn passes wake="notify" cleanly through Hermes message_agent_tool.
                        raw = message_agent.message_agent_tool(
                            target="assistant-researcher",
                            message="Research Gaussian splatting improvements",
                            agent=agent,
                        )
                        result = json.loads(raw)
                        self.assertEqual(result.get("status"), "queued", result)
                        self.assertEqual(len(captured), 1)
                        self.assertEqual(captured[0][1], research_dir.resolve())
                        self.assertEqual(captured[0][2], "notify")

                        # 2. A teammate's turn may message another teammate through the
                        # same stock delivery; it never creates Assistant work.
                        agent._turn_author = {"id": "bot:other", "is_bot": True}
                        onward = json.loads(
                            message_agent.message_agent_tool(
                                target="assistant-researcher",
                                message="Teammate ask",
                                agent=agent,
                            )
                        )
                        self.assertEqual(onward.get("status"), "queued", onward)
                        self.assertEqual(len(captured), 2)
                        self.assertEqual(captured[1][1], research_dir.resolve())

                        # A teammate can also send a late result back to Avatar.
                        agent.persistence = SimpleNamespace(scope=SimpleNamespace(profile_dir=research_dir))
                        agent._turn_author = None
                        back = json.loads(
                            message_agent.message_agent_tool(
                                target="assistant-companion",
                                message="Late result",
                                agent=agent,
                            )
                        )
                        self.assertEqual(back.get("status"), "queued", back)
                        self.assertEqual(captured[2][1], companion_dir.resolve())
                        del agent.persistence

                        # 3. Malformed native assistant-human author is still refused.
                        agent._turn_author = {"id": "assistant-human:not-hex"}
                        forged = json.loads(
                            message_agent.message_agent_tool(
                                target="assistant-researcher",
                                message="Forged human ask",
                                agent=agent,
                            )
                        )
                        self.assertEqual(forged.get("status"), "unavailable", forged)
                    finally:
                        with server._sessions_lock:
                            server._sessions.pop("test-acp-companion", None)
            finally:
                bot_mode_dm._start_delivery = prev_delivery
                if prev_marker is None:
                    if hasattr(bot_mode_dm, "_assistant_native_handoff_root"):
                        delattr(bot_mode_dm, "_assistant_native_handoff_root")
                else:
                    bot_mode_dm._assistant_native_handoff_root = prev_marker
                reset_hermes_home_override(token)


    def test_message_agent_history_keeps_only_worker_identities(self):
        import importlib.util
        from acp_adapter import tools

        spec = importlib.util.spec_from_file_location(
            "assistant_acp_lifecycle", Path(__file__).parents[1] / "src-tauri" / "src" / "hermes_acp_lifecycle.py")
        lifecycle = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(lifecycle)
        originals = (tools.build_tool_start, tools.build_tool_complete)
        try:
            lifecycle.install_bot_delivery_metadata()
            self.assertIsNot(tools.build_tool_complete, originals[1], "The installed formatter is not the pinned one.")

            def shown(update):
                return json.loads(update.content[0].content.text)

            start = tools.build_tool_start("call", "message_agent", {"target": "research", "message": "private brief"})
            self.assertEqual(shown(start), {"messageAgent": [{"target": "research"}]})
            receipt = {"status": "queued", "delivery_id": "dm-1", "to": "@research", "process_id": "proc-1",
                       "detail": "queued detail", "avatar_profile_id": "research"}
            done = tools.build_tool_complete("call", "message_agent", json.dumps(receipt))
            self.assertEqual(shown(done), {"messageAgent": [{"profileId": "research", "deliveryId": "dm-1"}]})
            self.assertEqual(done.raw_output, {"avatarBotDeliveries": [
                {"avatar_profile_id": "research", "delivery_id": "dm-1", "status": "queued"}]})
            fan_out = tools.build_tool_complete("call", "message_agent", json.dumps({"fan_out": [
                receipt, {"status": "unavailable", "to": "@builder", "detail": "busy"}]}))
            self.assertEqual(shown(fan_out), {"messageAgent": [
                {"profileId": "research", "deliveryId": "dm-1"}, {"target": "@builder"}]})
        finally:
            tools.build_tool_start, tools.build_tool_complete = originals

if __name__ == "__main__":
    unittest.main()
