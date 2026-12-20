"""Real Hermes selection of the Pocket plugin, against a temporary HERMES_HOME.

Skipped unless these point at a real install:
  ASSISTANT_HERMES_SOURCE   the Hermes source tree (hermes-agent-1.0.0)
  ASSISTANT_HERMES_PYTHON   the Hermes virtualenv python
  ASSISTANT_POCKET_ROOT     an installed speech/pocket directory, used read-only

Only the temporary HERMES_HOME is written. The speech root is checked for files and
never spawned, so no helper process starts and no embedding or log is written there.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

TESTS = Path(__file__).resolve().parent
SRC_TAURI = TESTS.parents[0] / "src-tauri/src"
HERMES_TTS = SRC_TAURI / "hermes_tts.py"
HERMES_VOICE = SRC_TAURI / "hermes_voice.py"

SOURCE = os.environ.get("ASSISTANT_HERMES_SOURCE")
HERMES_PYTHON = os.environ.get("ASSISTANT_HERMES_PYTHON")
POCKET_ROOT = os.environ.get("ASSISTANT_POCKET_ROOT")

# Runs inside Hermes' own interpreter: registers our provider in Hermes' registry,
# then asks Hermes which streamer it would use for the configured speech.
CHILD = r'''
import importlib.util, json, sys
sys.path.insert(0, sys.argv[1])
spec = importlib.util.spec_from_file_location("hermes_voice_child", sys.argv[2])
voice = importlib.util.module_from_spec(spec)
spec.loader.exec_module(voice)

class Ctx:
    def register_tts_provider(self, provider):
        from agent.tts_registry import _registry
        _registry.register(provider)

voice._register_pocket_tts(Ctx())

from hermes_cli.config import read_raw_config
from speech.synthesis.streaming import resolve_streaming_provider
tts = read_raw_config().get("tts", {})
streamer = resolve_streaming_provider(tts)
print(json.dumps({
    "provider": tts.get("provider"),
    "has_pocket_command_entry": "pocket" in (tts.get("providers") or {}),
    "streamer": type(streamer).__name__,
    "plugin": getattr(getattr(streamer, "_provider", None), "name", None),
    "sample_rate": getattr(streamer, "sample_rate", None),
}))
'''


@unittest.skipUnless(SOURCE and HERMES_PYTHON and POCKET_ROOT,
                     "set ASSISTANT_HERMES_SOURCE, ASSISTANT_HERMES_PYTHON and ASSISTANT_POCKET_ROOT")
class HermesPocketSelectionTests(unittest.TestCase):
    def test_hermes_chooses_the_pocket_plugin_for_the_configured_speech(self):
        with tempfile.TemporaryDirectory(prefix="pocket-hermes-home-") as home:
            env = dict(os.environ, HERMES_HOME=home, PYTHONDONTWRITEBYTECODE="1")
            configure = subprocess.run(
                [HERMES_PYTHON, "-I", str(HERMES_TTS), "configure", "--source", SOURCE,
                 "--home", home, "--root", POCKET_ROOT, "--provider", "pocket"],
                env=env, capture_output=True, text=True, timeout=120)
            self.assertEqual(configure.returncode, 0, configure.stderr[-2000:])

            child = subprocess.run(
                [HERMES_PYTHON, "-I", "-c", CHILD, SOURCE, str(HERMES_VOICE)],
                env=env, capture_output=True, text=True, timeout=120, cwd=home)
            self.assertEqual(child.returncode, 0, child.stderr[-2000:])
            report = json.loads(child.stdout.strip().splitlines()[-1])

        self.assertEqual(report["provider"], "pocket")
        self.assertFalse(report["has_pocket_command_entry"], "the command entry must be deleted")
        self.assertEqual(report["streamer"], "_PluginPCMStreamer")
        self.assertEqual(report["plugin"], "pocket")
        self.assertEqual(report["sample_rate"], 24000)


if __name__ == "__main__":
    unittest.main()
