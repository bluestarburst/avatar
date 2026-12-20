"""The bundled voice meter against Hermes' real recorder and plugin event edge.

Only the microphone is substituted: the test sets what Hermes' recorder reports.
"""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")
ADAPTER = Path(__file__).parents[1] / "src-tauri/src/hermes_native_conversation.py"
PLUGIN = Path(__file__).parents[1] / "src-tauri/resources/hermes-plugins/assistant-voice-meter"
EVENT = "plugin.assistant-voice-meter.level"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Viewer:
    def __init__(self):
        self.frames = []

    def write(self, frame):
        self.frames.append(frame)
        return True


class VoiceMeter(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SOURCE, "ASSISTANT_TEST_HERMES_SOURCE")
        if SOURCE not in sys.path:
            sys.path.insert(0, SOURCE)
        self.meter = load("assistant_voice_meter", PLUGIN / "__init__.py")

    def test_levels_follow_the_recorder_and_reach_connected_clients(self):
        from hermes_cli import voice
        from speech.voice.mode import AudioRecorder
        from tui_gateway import server
        recorder, viewer = AudioRecorder(), Viewer()
        meter = self.meter.Meter(self.meter._broadcast)
        with patch.object(voice, "_continuous_recorder", recorder), \
                patch.object(server, "_live_transports", {viewer}):
            self.assertEqual(meter.tick(), self.meter.IDLE_SECONDS)
            self.assertEqual(viewer.frames, [])
            recorder._recording, recorder._current_rms = True, 2000
            self.assertEqual(meter.tick(), self.meter.ACTIVE_SECONDS)
            meter.tick()
            recorder._current_rms = 32767
            meter.tick()
            recorder._recording = False
            meter.tick()
            meter.tick()
        events = [frame["params"] for frame in viewer.frames]
        self.assertEqual([event["type"] for event in events], [EVENT] * 3)
        self.assertEqual([event["payload"] for event in events], [{"level": 0.5}, {"level": 1.0}, {"level": 0.0}])

    def test_a_process_without_voice_is_not_made_to_load_it(self):
        with patch.dict(sys.modules):
            sys.modules.pop("hermes_cli.voice", None)
            self.assertIsNone(self.meter.recording_level())
            self.assertNotIn("hermes_cli.voice", sys.modules)

    def test_setup_installs_the_plugin_where_hermes_loads_it_once(self):
        adapter = load("assistant_voice_meter_adapter", ADAPTER)
        sources = {name: (PLUGIN / name).read_text(encoding="utf-8") for name in ("__init__.py", "plugin.yaml")}
        with tempfile.TemporaryDirectory(prefix="assistant-voice-meter-") as home, \
                patch.dict(os.environ, HERMES_HOME=home):
            adapter.install_plugin(home, ADAPTER.read_text(encoding="utf-8"), voice_meter=sources)
            from hermes_cli.config import load_config
            self.assertIn("assistant-voice-meter", load_config()["plugins"]["enabled"])
            from hermes_cli.plugins import discover_plugins, get_plugin_manager
            discover_plugins(force=True)
            discover_plugins(force=True)
            loaded = [item for item in get_plugin_manager().list_plugins() if item["name"] == "assistant-voice-meter"]
            self.assertEqual([(item["enabled"], item["error"]) for item in loaded], [(True, None)])
        self.assertEqual(sum(thread.name == "assistant-voice-meter" for thread in threading.enumerate()), 1)


if __name__ == "__main__":
    unittest.main()
