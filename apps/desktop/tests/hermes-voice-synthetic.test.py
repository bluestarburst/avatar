"""Synthetic voice fixtures for Parakeet STT, Silero barge-in, and queue contracts.

No live microphone or downloaded model weights are required. Hermes gateway
integration stays behind ``ASSISTANT_TEST_HERMES_SOURCE`` like
``hermes-native-voice.test.py``.
"""
import importlib.util
import math
import os
import struct
import sys
import tempfile
import types
import unittest
import uuid
import wave
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).parents[1] / 'src-tauri/src'
stt_spec = importlib.util.spec_from_file_location('hermes_voice_stt', ROOT / 'hermes_voice_stt.py')
stt = importlib.util.module_from_spec(stt_spec)
stt_spec.loader.exec_module(stt)

voice_spec = importlib.util.spec_from_file_location('avatar_voice', ROOT / 'hermes_voice.py')
adapter = importlib.util.module_from_spec(voice_spec)
voice_spec.loader.exec_module(adapter)

SOURCE = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')


def pcm_sine(rate, seconds, amplitude, frequency=440.0):
    return [int(math.sin(2 * math.pi * frequency * index / rate) * amplitude) for index in range(int(rate * seconds))]


def write_wav(path, rate, samples, channels=1):
    with wave.open(str(path), 'wb') as output:
        output.setparams((channels, 2, rate, len(samples), 'NONE', 'not compressed'))
        if channels == 1:
            output.writeframes(struct.pack(f'<{len(samples)}h', *samples))
        else:
            output.writeframes(b''.join(struct.pack('<hh', sample, sample) for sample in samples))


class SyntheticSttFixtures(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='avatar-voice-synthetic-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'speech-models'
        parakeet = self.root / stt.PARAKEET_MODEL_ID
        parakeet.mkdir(parents=True)
        for name in ('encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'):
            (parakeet / name).write_bytes(b'')
        silero = self.root / stt.SILERO_VAD_ID
        silero.mkdir(parents=True)
        (silero / 'silero_vad.onnx').write_bytes(b'')
        self.env = patch.dict(os.environ, ASSISTANT_SPEECH_MODELS_ROOT=str(self.root))
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_whisper_amplitude_fixture_is_boosted_before_transcription(self):
        import numpy as np
        floats = np.asarray(pcm_sine(16_000, 0.5, 120), dtype=np.float32) / 32768.0
        before = max(abs(sample) for sample in floats)
        stt.normalize_quiet_speech(floats)
        after = max(abs(sample) for sample in floats)
        self.assertGreater(after, before)

    def test_background_noise_fixture_keeps_nominal_peaks(self):
        import numpy as np
        floats = np.asarray(pcm_sine(16_000, 0.5, 20_000), dtype=np.float32) / 32768.0
        before = max(abs(sample) for sample in floats)
        stt.normalize_quiet_speech(floats)
        self.assertAlmostEqual(max(abs(sample) for sample in floats), before, places=5)

    def test_transcription_preserves_rate_and_recovers_quiet_audio_with_dc_bias(self):
        engine = stt.ParakeetEngine()
        engine.recognizer = MagicMock()
        stream = engine.recognizer.create_stream.return_value
        stream.result.text = ' hello '
        for rate in (16000, 48000):
            path = self.root / 'quiet.wav'
            write_wav(path, rate, [13000 + x for x in pcm_sine(rate, 0.2, 120)])
            self.assertEqual(engine.transcribe_file(path), 'hello')
            actual_rate, samples = stream.accept_waveform.call_args.args
            self.assertEqual(actual_rate, rate)
            self.assertEqual(len(samples), rate // 5)
            self.assertAlmostEqual(float(samples.mean()), 0, places=5)
            self.assertGreater(float(samples.max()), 0.04)

    def test_barge_in_fixture_calls_voice_stop_path(self):
        gateway = MagicMock()
        voice = types.SimpleNamespace(_tts_playing=types.SimpleNamespace(is_set=lambda: False, set=lambda: None))
        adapter._capture = 'capture-id'
        adapter._barge_in('capture-id', gateway, voice)
        gateway._end_voice_chat.assert_called_once_with(stop_loop=False, stop_tts=True)
        gateway._broadcast_global_event.assert_called_once()
        self.assertEqual(gateway._broadcast_global_event.call_args[0][1]['type'], 'voice.barge_in')


class _ScriptedVad:
    """Stands in for sherpa_onnx's Silero detector; speech is scripted per block."""
    script = []
    instances = 0

    def __init__(self, config, buffer_size_in_seconds):
        type(self).instances += 1
        self.speech = False

    def accept_waveform(self, _floats):
        self.speech = type(self).script.pop(0) if type(self).script else False

    def is_speech_detected(self):
        return self.speech


class _FakeMonitor:
    """Scripted SileroBargeMonitor: speech_active() answers from a list."""
    def __init__(self, answers):
        self.answers = list(answers)

    def speech_active(self, _pcm, _rate):
        return self.answers.pop(0)


class SyntheticPrewarmAndEchoSafeBarge(unittest.TestCase):
    def test_prewarm_skips_unavailable_engine_and_retries_after_a_failed_load(self):
        provider = MagicMock(is_available=MagicMock(return_value=True))
        provider.warm.side_effect = [RuntimeError('model load failed'), None]
        with self.assertLogs('avatar_voice', level='WARNING'):
            self.assertFalse(adapter._prewarm(provider), 'a failed prewarm must not raise into Hermes startup')
        self.assertTrue(adapter._prewarm(provider), 'the next prewarm retries the unloaded engine')
        self.assertEqual(provider.warm.call_count, 2)
        absent = MagicMock(is_available=MagicMock(return_value=False))
        self.assertTrue(adapter._prewarm(absent))
        absent.warm.assert_not_called()

    def test_prewarm_starts_once_from_the_serving_process_not_at_registration(self):
        started = []
        with patch.object(adapter, '_provider', MagicMock()), patch.object(adapter, '_prewarm_started', False), \
                patch.object(adapter.threading, 'Thread', lambda **kw: MagicMock(start=lambda: started.append(kw['name']))):
            self.assertTrue(adapter._start_prewarm())
            self.assertFalse(adapter._start_prewarm(), 'a second status request must not load the engine again')
        self.assertEqual(started, ['avatar-parakeet-prewarm'])
        source = Path(adapter.__file__).read_text(encoding='utf-8')
        register = source[source.index('def register(ctx):'):source.index('def _register_pocket_tts')]
        self.assertNotIn('_prewarm', register, 'registration runs in every plugin-discovering process')

    def test_silero_prepare_loads_once_per_rate_and_confirms_speech_per_block(self):
        import numpy as np
        vad = types.SimpleNamespace(VadModelConfig=MagicMock(return_value=MagicMock()),
                                    VoiceActivityDetector=_ScriptedVad)
        _ScriptedVad.instances, _ScriptedVad.script = 0, [False, True, True, False]
        with tempfile.TemporaryDirectory(prefix='avatar-silero-') as root, \
                patch.dict(sys.modules, {'sherpa_onnx': vad}), patch.dict(os.environ, ASSISTANT_SPEECH_MODELS_ROOT=root):
            monitor = stt.SileroBargeMonitor()
            monitor.prepare(16000)
            monitor.prepare(16000)
            self.assertEqual(_ScriptedVad.instances, 1, 'prepare must not reload the same detector')
            block = np.zeros(1600, dtype=np.int16)
            self.assertEqual([monitor.speech_active(block, 16000) for _ in range(4)], [False, True, True, False])
            self.assertFalse(monitor.speaking)

    def test_echo_safe_barge_needs_declared_echo_cancellation_and_sustained_speech(self):
        import numpy as np
        block = np.zeros(1600, dtype=np.int16)
        state = dict(_capture='capture', _echo_cancelled=True, _remote=True, _remote_playing=True, _muted=False,
                     _barge_speech_samples=0)
        with patch.multiple(adapter, **state), patch.object(adapter, '_barge_in') as barge_in:
            # Three blocks (0.3 s) of speech followed by silence is a backchannel, not an interruption.
            with patch.object(adapter, '_barge_monitor', _FakeMonitor([True, True, True, False, True, True, True, False])):
                for _ in range(8):
                    adapter._echo_safe_barge('capture', 'gateway', 'voice', 16000, block)
            barge_in.assert_not_called()
            # Four blocks (0.4 s) of continuous speech interrupts exactly once.
            with patch.object(adapter, '_barge_monitor', _FakeMonitor([True, True, True, True, True])):
                for _ in range(5):
                    adapter._echo_safe_barge('capture', 'gateway', 'voice', 16000, block)
            barge_in.assert_called_once_with('capture', 'gateway', 'voice')

    def test_echo_safe_barge_gate_lets_mute_hangup_and_undeclared_echo_win(self):
        monitor = _FakeMonitor([])
        open_state = dict(_capture='capture', _echo_cancelled=True, _remote=True, _remote_playing=True, _muted=False)
        with patch.multiple(adapter, **open_state), patch.object(adapter, '_barge_monitor', monitor):
            self.assertTrue(adapter._echo_safe_barge_active('capture'))
            for override in (dict(_muted=True), dict(_echo_cancelled=False), dict(_remote_playing=False),
                             dict(_remote=False), dict(_capture=None)):
                with patch.multiple(adapter, **override):
                    self.assertFalse(adapter._echo_safe_barge_active('capture'), override)
            self.assertFalse(adapter._echo_safe_barge_active('another-call'), 'a stale call must not interrupt')
        with patch.multiple(adapter, **open_state), patch.object(adapter, '_barge_monitor', None):
            self.assertFalse(adapter._echo_safe_barge_active('capture'))

    def test_echo_cancellation_flag_must_be_a_boolean_before_any_capture_starts(self):
        with self.assertRaisesRegex(ValueError, 'Invalid native voice operation'):
            adapter.control(dict(action='start', session_id=str(uuid.uuid4()), source='remote', echo_cancelled='yes'))


@unittest.skipUnless(SOURCE, 'Set ASSISTANT_TEST_HERMES_SOURCE for Hermes-backed synthetic voice tests')
class HermesContinuousVoiceSynthetic(unittest.TestCase):
    def test_continuous_multi_turn_fixture_submits_separate_transcripts(self):
        sys.path.insert(0, SOURCE)
        import hermes_bootstrap  # noqa: F401
        from hermes_cli.config import save_config
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        temp = tempfile.TemporaryDirectory(prefix='avatar-voice-gateway-')
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        token = set_hermes_home_override(home)
        self.addCleanup(reset_hermes_home_override, token)
        save_config({'tts': {'provider': 'pocket'}}, merge_existing=True)
        provider = types.SimpleNamespace(
            warm=lambda: None,
            is_available=lambda: True,
            transcribe=MagicMock(side_effect=[
                dict(success=True, transcript='first question', provider=adapter.PROVIDER),
                dict(success=True, transcript='follow-up question', provider=adapter.PROVIDER),
            ]),
        )
        with patch.object(adapter, '_provider', provider), patch.object(adapter, 'qualified', return_value=True):
            wav = home / 'speech.wav'
            write_wav(wav, 16_000, pcm_sine(16_000, 0.2, 9000))
            first = provider.transcribe(str(wav))
            second = provider.transcribe(str(wav))
        self.assertEqual([first['transcript'], second['transcript']], ['first question', 'follow-up question'])


if __name__ == '__main__':
    unittest.main()