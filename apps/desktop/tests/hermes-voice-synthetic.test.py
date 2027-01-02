"""Synthetic voice fixtures for Parakeet STT, live transcripts and floor decisions.

No live microphone, Hermes source or downloaded model weights are required.
"""
import importlib.util
import math
import os
import struct
import tempfile
import unittest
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
            # The word keeps its own length, with the silence Parakeet needs around it.
            lead = int(rate * 0.3)
            self.assertEqual(len(samples), rate // 5 + 2 * lead)
            self.assertFalse(samples[:lead].any() or samples[-lead:].any())
            self.assertAlmostEqual(float(samples.mean()), 0, places=5)
            self.assertGreater(float(samples.max()), 0.04)


class SyntheticPrewarm(unittest.TestCase):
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


def frames(seconds, loud):
    return b'\x00\x00' * int(seconds * 16000) if not loud else struct.pack('<hh', loud, -loud) * int(seconds * 8000)


class LiveUtterance(unittest.TestCase):
    """The rolling transcript, with a decoder that reports how much audio it read."""

    def setUp(self):
        self.reads, self.pauses, self.starts = [], [], []
        def read(samples):
            self.reads.append(round(len(samples) / 16000, 2))
            return f'text {len(self.reads)}'
        self.live = stt.LiveUtterance(read, lambda: self.voiced, on_speech=lambda: self.starts.append(1), on_pause=self.pauses.append)

    def push(self, *spans):
        for seconds, loud in spans:
            data, self.voiced = frames(seconds, loud), bool(loud)
            for start in range(0, len(data), 3200):
                self.live.push(data[start:start + 3200])

    def test_final_text_is_ready_at_the_pause_and_finishing_reads_nothing_more(self):
        self.push((1, 0), (.6, 3000), (.9, 0))
        self.assertEqual((self.reads, self.pauses, self.starts), ([1.3], ['text 1'], [1]))
        self.assertEqual(self.live.finish(), 'text 1')
        self.assertEqual(len(self.reads), 1)

    def test_speech_after_the_pause_is_read_again_and_quiet_words_are_not_lost(self):
        self.push((.6, 3000), (.4, 0), (.6, 3000), (.3, 0))
        self.assertEqual(self.pauses, ['text 1', 'text 3'])
        self.push((.1, 90))  # A whispered last word.
        self.assertEqual(self.live.finish(), 'text 4')

    def test_silence_is_never_read(self):
        self.push((5, 0))
        self.assertEqual((self.reads, self.starts, self.live.finish() if not self.live._first else ''), ([], [], ''))

    def test_long_speech_is_closed_at_a_pause_so_each_reading_stays_short(self):
        self.push((13, 3000), (.8, 0), (1, 3000), (.3, 0))
        self.assertLessEqual(max(self.reads), 12.2)
        self.assertLess(self.reads[-1], 3)
        finished = self.live.finish()
        self.assertTrue(finished.startswith(self.pauses[0].split()[0]), finished)
        self.assertTrue(finished.endswith(f'text {len(self.reads)}'), finished)

    def test_continuous_speech_is_split_into_bounded_parts_without_a_pause(self):
        self.push((31, 3000), (.3, 0))
        self.assertLessEqual(max(self.reads), 12.2)
        self.assertGreaterEqual(len(self.live._closed), 2)
        self.assertTrue(self.live.finish())


class SpeechGateNoise(unittest.TestCase):
    # Steady background sound is not a caller, but quiet speech and short words are.

    def feed(self, gate, levels, flags):
        return [gate._step(level, flag) for level, flag in zip(levels, flags)]

    def test_rejects_steady_television_babble_and_fan_noise(self):
        for level in (500, 1000, 2000, 4000):
            gate = stt.SpeechGate(speech=lambda _block: True)
            flags = [False, False, False] + [True] * 60
            voiced = self.feed(gate, [level] * len(flags), flags)
            self.assertFalse(any(voiced), f'steady noise at {level} became speech')

    def test_caller_speech_over_television_is_heard_and_the_television_does_not_return(self):
        levels = [500] * 15 + [2600, 3200, 2800, 3500, 3000, 3300, 2900, 3400, 3100, 3000] + [500] * 25
        flags = [False, False, False] + [True] * (len(levels) - 3)
        gate = stt.SpeechGate(speech=lambda _block: True)
        voiced = self.feed(gate, levels, flags)
        self.assertTrue(any(voiced[15:25]))
        self.assertFalse(any(voiced[:15]))
        self.assertFalse(any(voiced[28:]), 'the three held blocks after speech end, then silence')

    def test_quiet_speech_and_a_short_yes_are_voiced(self):
        quiet = stt.SpeechGate(speech=lambda _block: True)
        levels = [25] * 10 + [300, 340, 320, 310, 330, 300, 320, 310] + [25] * 15
        flags = [False] * 10 + [True] * 8 + [False] * 15
        voiced = self.feed(quiet, levels, flags)
        self.assertGreaterEqual(sum(voiced[10:18]), 6)
        self.assertFalse(any(voiced[18:]))
        yes = stt.SpeechGate(speech=lambda _block: True)
        levels = [25] * 5 + [300, 320, 310] + [25] * 12
        flags = [False] * 5 + [True] * 3 + [False] * 12
        self.assertEqual(sum(self.feed(yes, levels, flags)), 3)

    def test_a_television_in_the_background_does_not_lower_pause_or_stop_a_reply(self):
        import numpy as np
        flags = iter([False, False, False] + [True] * 100)
        gate = stt.SpeechGate(speech=lambda _block: next(flags))
        floor = adapter._sibling('hermes_voice_duplex').Floor(
            np, gate, lambda _samples: None, lambda: [], lambda work, done: done(work()))
        floor.set_playing(True)
        for _ in range(30):
            floor.feed(np.full(1600, 500, dtype='<i2'))
        self.assertEqual(floor.floor, 'play')
        self.assertIsNone(floor.held)


class FloorDecisions(unittest.TestCase):
    """What counts as an interruption, without any audio."""

    def test_words_decide(self):
        floor = adapter._sibling('hermes_voice_duplex')
        for text, spoken, expected in (
                ('Mm hmm.', ['It has a garden.'], 'play'), ('mm-hmm', ['It has a garden.'], 'play'),
                ('I see.', ['It has a garden.'], 'play'), ('Yeah, okay.', ['It has a garden.'], 'play'),
                ('Yeah.', ['Shall I book it?'], 'stop'), ('It.', ['It has a garden.'], 'stop'),
                ('Yeah but wait', ['It has a garden.'], 'stop'), ('No.', ['It has a garden.'], 'stop'),
                ('', ['It has a garden.'], 'play'), (None, [], 'stop')):
            self.assertEqual(floor.judge(text, spoken, 16000), expected, text)
        self.assertEqual(floor.judge(None, [], 4000), 'play', 'a short unreadable noise is not an interruption')

    def test_our_own_words_are_echo_and_other_words_are_not(self):
        echo = adapter._sibling('hermes_voice_duplex').is_echo
        reply = 'The first option is a small hotel near the harbor. It has a garden, a library, and breakfast.'
        for text in ('is a small hotel near the harbour', 'has a garden a library and', 'arden, a library, and breakf'):
            self.assertTrue(echo(text, reply), text)
        for text in ('tell me about the second one', 'is there a pool', 'garden', 'hold on', ''):
            self.assertFalse(echo(text, reply), text)


if __name__ == '__main__':
    unittest.main()
