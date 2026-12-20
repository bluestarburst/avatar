"""Real Hermes command-provider selection, with disposable WAV-producing commands.

No voice weights, credentials, inference endpoint, or user profile is required.
"""
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import wave

SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")
HELPER = Path(__file__).resolve().parents[1] / "src-tauri/src/hermes_tts.py"


@unittest.skipUnless(SOURCE, "Set ASSISTANT_TEST_HERMES_SOURCE to the qualified Hermes release")
class SpeechSelectionContract(unittest.TestCase):
    def test_request_uses_selected_engine_when_hermes_has_another_engine_configured(self):
        with tempfile.TemporaryDirectory(prefix="avatar-tts-contract-") as temporary:
            base = Path(temporary)
            home = base / "hermes"
            home.mkdir()
            # These unrelated settings and files must survive every partial projection.
            (home / "config.yaml").write_text("model:\n  provider: ollama\n  default: user-selected\ncustom_user_setting: keep-me\n")
            identity = home / "SOUL.md"
            identity.write_text("User-owned character instructions.\n")
            credential = home / ".env"
            credential.write_text("USER_OWNED_PLACEHOLDER=preserve\n")
            before = (identity.read_bytes(), credential.read_bytes())
            roots = {}
            for engine, amplitude in [("pocket", 320), ("omnivoice", 640)]:
                root = base / engine
                if os.name == "nt":
                    # A symlinked Windows python.exe cannot find its stdlib under -I;
                    # a real stdlib-only venv matches the managed runtime layout.
                    root.mkdir(parents=True)
                    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(root / "runtime")],
                                   check=True, timeout=120)
                else:
                    (root / "runtime/bin").mkdir(parents=True)
                    (root / "runtime/bin/python").symlink_to(sys.executable)
                (root / "omnivoice_provider.py").write_text(
                    "import argparse,struct,wave,sys\n"
                    "assert sys.flags.isolated == 1, 'speech must ignore the parent Python environment'\n"
                    "p=argparse.ArgumentParser();p.add_argument('operation');p.add_argument('--input');p.add_argument('--output');p.add_argument('--speed');a=p.parse_args()\n"
                    "with wave.open(a.output,'wb') as w:\n"
                    " w.setnchannels(1);w.setsampwidth(2);w.setframerate(24000)\n"
                    f" w.writeframes(struct.pack('<h',{amplitude})*2400)\n"
                )
                roots[engine] = root

            def call(operation, engine):
                output = base / f"{engine}.wav"
                args = [sys.executable, str(HELPER), "serve" if operation == "generate" else operation, "--source", SOURCE,
                        "--home", str(home), "--root", str(roots[engine]), "--provider", engine]
                payload = json.dumps({"operation": "generate", "text": "A short voice reply.",
                                      "speed": 1, "output": str(output)})
                env = os.environ.copy()
                for name in ["ASSISTANT_HERMES_ROOT", "HERMES_PROFILE", "HERMES_CONFIG", "HERMES_CONFIG_PATH"]:
                    env.pop(name, None)
                result = subprocess.run(args, input=payload, text=True,
                                        capture_output=True, env=env, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout), output

            call("configure", "pocket")
            for engine, amplitude in [("omnivoice", 640), ("pocket", 320)]:
                with self.subTest(engine=engine):
                    result, output = call("generate", engine)
                    self.assertEqual(result["provider"], engine)
                    with wave.open(str(output)) as audio:
                        self.assertEqual(struct.unpack("<h", audio.readframes(1))[0], amplitude)
                    self.assertEqual((identity.read_bytes(), credential.read_bytes()), before)
                    config = (home / "config.yaml").read_text()
                    self.assertIn("user-selected", config)
                    self.assertIn("keep-me", config)


if __name__ == "__main__":
    unittest.main()
