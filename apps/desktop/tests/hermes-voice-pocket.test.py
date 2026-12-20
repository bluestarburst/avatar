"""Pocket as a Hermes plugin TTS provider: registration, availability, routing, fallback.

Uses a fake TTSProvider base and a fake speech helper, so no Hermes tree or model is
needed. The Hermes-side selection is covered by hermes-pocket-integration.test.py.
"""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest

HERMES_VOICE = Path(__file__).resolve().parents[1] / "src-tauri/src/hermes_voice.py"


def install_fake_hermes_base():
    """hermes_voice imports TTSProvider lazily; give it a base class with Hermes' ABC shape."""
    if "agent.tts_provider" in sys.modules:
        return
    agent = types.ModuleType("agent")
    base = types.ModuleType("agent.tts_provider")

    class TTSProvider:
        streams_pcm = False
        stream_sample_rate = None

        def is_available(self):
            return True

        def warm(self):
            pass

        def release(self):
            pass

    base.TTSProvider = TTSProvider
    agent.tts_provider = base
    sys.modules["agent"] = agent
    sys.modules["agent.tts_provider"] = base


def load_voice():
    install_fake_hermes_base()
    spec = importlib.util.spec_from_file_location("hermes_voice_pocket_under_test", HERMES_VOICE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # stdlib imports only; Hermes is imported lazily
    return module


class FakeCtx:
    def __init__(self, fail=False):
        self.providers = []
        self.fail = fail

    def register_tts_provider(self, provider):
        if self.fail:
            raise RuntimeError("registry rejected the provider")
        self.providers.append(provider)


class FakeHelper:
    """Records the calls the plugin makes to the speech helper."""

    def __init__(self, pcm=((1, 2), (3,)), rate=24000):
        self.requests = []
        self.streams = []
        self.pcm = pcm
        self.rate = rate

    def request(self, payload, python=None):
        self.requests.append((payload, python))
        if payload["operation"] == "prepare":
            return {"ready": True}
        return {"file_path": payload["output"]}

    def stream(self, payload, python=None):
        self.streams.append((payload, python))
        yield "header", {"sampleRate": self.rate, "channels": 1, "sampleFormat": "s16le"}
        for piece in self.pcm:
            yield "pcm", bytes(piece)


class PocketPluginTests(unittest.TestCase):
    def setUp(self):
        self.voice = load_voice()
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir()
        self.root = Path(self.tmp.name) / "speech"
        self.root.mkdir()
        self.python = Path(self.tmp.name) / "python.exe"
        self.python.write_bytes(b"")
        self.saved_home = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = str(self.home)
        self.helper = FakeHelper()
        self.original_helper = self.voice._pocket_helper
        self.voice._pocket_helper = lambda root: self.helper

    def tearDown(self):
        self.voice._pocket_helper = self.original_helper
        if self.saved_home is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self.saved_home
        self.tmp.cleanup()

    def configure(self):
        (self.root / "omnivoice_provider.py").write_text("", encoding="utf-8")
        (self.root / "reference.json").write_text("{}", encoding="utf-8")
        (self.home / self.voice.POCKET_TTS_CONFIG).write_text(
            json.dumps({"root": str(self.root), "python": str(self.python)}), encoding="utf-8")

    def provider(self):
        ctx = FakeCtx()
        self.voice._register_pocket_tts(ctx)
        self.assertEqual(len(ctx.providers), 1)
        return ctx.providers[0]

    def test_registers_pcm_streaming_provider_at_model_rate(self):
        provider = self.provider()
        self.assertEqual(provider.name, "pocket")
        self.assertTrue(provider.streams_pcm)
        self.assertEqual(provider.stream_sample_rate, 24000)

    def test_registration_failure_is_contained(self):
        self.voice._register_pocket_tts(FakeCtx(fail=True))  # must not raise into STT setup

    def test_unavailable_without_configuration(self):
        self.assertFalse(self.provider().is_available())

    def test_unavailable_when_runtime_files_are_missing(self):
        (self.home / self.voice.POCKET_TTS_CONFIG).write_text(
            json.dumps({"root": str(self.root), "python": str(self.python)}), encoding="utf-8")
        self.assertFalse(self.provider().is_available())  # helper and reference not installed yet

    def test_available_when_runtime_is_installed(self):
        self.configure()
        self.assertTrue(self.provider().is_available())

    def test_non_pcm_format_falls_back_at_call_time(self):
        self.configure()
        provider = self.provider()
        with self.assertRaises(NotImplementedError):
            provider.stream("hello", format="opus")  # raised on call, not on iteration
        self.assertEqual(self.helper.streams, [])

    def test_non_unit_speed_falls_back_at_call_time(self):
        self.configure()
        with self.assertRaises(NotImplementedError):
            self.provider().stream("hello", format="pcm", speed=1.5)

    def test_profile_home_override_is_where_pocket_settings_are_read(self):
        profile = Path(self.tmp.name) / "profiles" / "assistant-companion"
        profile.mkdir(parents=True)
        (self.root / "omnivoice_provider.py").write_text("", encoding="utf-8")
        (self.root / "reference.json").write_text("{}", encoding="utf-8")
        (profile / self.voice.POCKET_TTS_CONFIG).write_text(
            json.dumps({"root": str(self.root), "python": str(self.python)}), encoding="utf-8")
        constants = types.ModuleType("hermes_constants")
        constants.get_hermes_home = lambda: profile
        sys.modules["hermes_constants"] = constants
        try:
            self.assertTrue(self.provider().is_available())
        finally:
            sys.modules.pop("hermes_constants", None)
        # The process home is still the empty root. Without the override, Pocket is not configured.
        self.assertFalse(self.provider().is_available())

    def test_stream_yields_pcm_from_the_helper_at_the_selected_runtime(self):
        self.configure()
        provider = self.provider()
        chunks = list(provider.stream("hello", format="pcm", voice=None, model=None, speed=1))
        self.assertEqual(chunks, [b"\x01\x02", b"\x03"])
        payload, python = self.helper.streams[0]
        self.assertEqual(payload, {"text": "hello"})
        self.assertEqual(python, str(self.python))

    def test_stream_rejects_a_header_at_another_sample_rate(self):
        self.configure()
        self.helper.rate = 16000
        with self.assertRaisesRegex(RuntimeError, "sample rate"):
            list(self.provider().stream("hello", format="pcm"))

    def test_synthesize_renders_whole_file_as_wav(self):
        self.configure()
        provider = self.provider()
        returned = provider.synthesize("hello", str(self.root / "out.mp3"), speed=None, format="mp3")
        payload, python = self.helper.requests[-1]
        self.assertEqual(payload["operation"], "generate")
        self.assertEqual(payload["speed"], 1.0)
        self.assertTrue(payload["output"].endswith("out.wav"))
        self.assertEqual(returned, payload["output"])
        self.assertEqual(python, str(self.python))

    def test_synthesize_passes_the_configured_speed(self):
        self.configure()
        self.provider().synthesize("hello", str(self.root / "out.wav"), speed=1.25)
        self.assertEqual(self.helper.requests[-1][0]["speed"], 1.25)

    def test_warm_prepares_the_helper(self):
        self.configure()
        self.provider().warm()
        self.assertEqual(self.helper.requests[-1][0], {"operation": "prepare"})

    def test_stream_without_configuration_raises_cleanly(self):
        provider = self.provider()
        with self.assertRaisesRegex(RuntimeError, "not configured"):
            list(provider.stream("hello", format="pcm"))


if __name__ == "__main__":
    unittest.main()
