"""Avatar's adapter against actual pinned Hermes recording/STT/TTS contracts.

Model inference is substituted; the call feeds audio, so there is no device.
Hermes performs its real VAD callback, live transcription dispatch, silence and
stop handling. scripts/voice-duplex-replay.py runs the real speech models.
"""
import base64
import importlib.util
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch
import uuid
import wave

SOURCE = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
if not SOURCE:
    raise RuntimeError('Set ASSISTANT_TEST_HERMES_SOURCE to the pinned Avatar Hermes source')
sys.path.insert(0, SOURCE)
import hermes_bootstrap

spec = importlib.util.spec_from_file_location('avatar_voice', Path(__file__).parents[1] / 'src-tauri/src/hermes_voice.py')
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class NativeVoiceContracts(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='avatar-native-voice-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        token = set_hermes_home_override(self.home)
        self.addCleanup(reset_hermes_home_override, token)
        from hermes_cli.config import save_config
        save_config({'tts': {'provider': 'pocket'}, 'voice': {'beep_enabled': True},
                     'custom_user_setting': 'preserve'}, merge_existing=True)
        from tui_gateway import server as gateway
        from hermes_cli import voice
        self.voice, self.gateway = voice, gateway
        # Hermes releases TTS leases on daemon threads that can recreate home
        # directories; join them (after the hang-up below) before removing the home.
        self.addCleanup(lambda: [thread.join(30) for thread in threading.enumerate()
                                 if thread.name.startswith('tts-lease-')])
        self.addCleanup(lambda: gateway._end_voice_chat(stop_loop=True, stop_tts=True))
        self.addCleanup(lambda: setattr(adapter, '_capture', None))
        self.events = []
        test = self
        class Transport:
            def write(self, frame):
                params = frame['params']
                if params['type'] == 'assistant.voice':
                    value = params['payload']
                    test.events.append((value['sessionId'], value['type'], value['payload']))
                return True
            def close(self): pass
        transport = Transport()
        gateway.register_live_transport(transport)
        self.addCleanup(gateway.unregister_live_transport, transport)
        models_root = self.home / 'speech-models'
        parakeet = models_root / 'sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming'
        parakeet.mkdir(parents=True)
        for name in ('encoder.int8.onnx', 'encoder.int8.weights', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'):
            (parakeet / name).write_bytes(b'')
        (models_root / 'silero-vad').mkdir(parents=True)
        (models_root / 'silero-vad' / 'silero_vad.onnx').write_bytes(b'')
        self.environment = patch.dict(os.environ, HERMES_HOME=str(self.home), HERMES_VOICE='0', HERMES_VOICE_TTS='0',
                                      HERMES_DISABLE_LAZY_INSTALLS='1', ASSISTANT_SPEECH_MODELS_ROOT=str(models_root))
        self.environment.start(); self.addCleanup(self.environment.stop)
        # Files of an installed Pocket voice; nothing here runs it.
        for name in ('python', 'omnivoice_provider.py', 'reference.json'):
            (self.home / name).touch()
        self.pocket = self.home / 'assistant-pocket-tts.json'
        self.pocket.write_text(json.dumps({'root': str(self.home), 'python': str(self.home / 'python')}), encoding='utf-8')

        from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
        manager = PluginManager(scope_key=str(self.home))
        context = PluginContext(PluginManifest(name='avatar-local-voice', source='user', path=str(self.home)), manager)
        adapter.register(context)
        # Model inference is substituted at the provider boundary in this suite.
        available = patch.object(adapter._provider, 'is_available', return_value=True)
        available.start()
        self.addCleanup(available.stop)
        # Loudness stands in for Silero, and `self.texts` for Parakeet.
        self.texts, self.reads = [], []
        def read(samples, *_rate):
            self.reads.append(len(samples))
            return self.texts[0] if self.texts else ''
        for target, name, value in ((adapter._voice_stt(), 'SileroSpeech', lambda **_options: (lambda block: bool(abs(block).max() > 300))),
                                    (adapter._provider.engine, 'transcribe_samples', read),
                                    (adapter._provider, 'warm', lambda: None),
                                    (adapter, '_tell_turn', lambda kind, **fields: self.told.append((kind, fields)))):
            substitute = patch.object(target, name, value)
            substitute.start()
            self.addCleanup(substitute.stop)
        self.told = []
        from speech.voice import mode as voice_mode
        import numpy as np
        import sounddevice
        self.np = np
        for substitute in (patch.object(voice_mode, '_import_audio', return_value=(sounddevice, np)),
                           patch.object(sounddevice, 'InputStream', side_effect=AssertionError('a call must not open a Hermes microphone'))):
            substitute.start()
            self.addCleanup(substitute.stop)
        clock = patch.object(voice_mode.time, 'monotonic', return_value=100)
        self.clock = clock.start()
        self.addCleanup(clock.stop)

    def start(self):
        self.capture, self.sequence = str(uuid.uuid4()), 0
        self.assertTrue(adapter.control(dict(action='start', session_id=self.capture))['active'])
        self.addCleanup(lambda: adapter._release_capture(self.capture))

    def feed(self, *spans):
        """(seconds, loudness) spans in 100 ms blocks; returns each floor in order."""
        floors = []
        for seconds, loud in spans:
            blocks = round(seconds * 10)
            for index in range(blocks):
                self.clock.return_value += .1
                # Real speech starts softer than its syllable peaks; a flat tone
                # is stationary noise to the adaptive gate.
                level = max(1, loud // 2) if loud and index == 0 and blocks > 1 else loud
                pcm = self.np.full(1600, level, dtype='<i2').tobytes()
                floors.append(adapter.control(dict(action='audio', session_id=self.capture, sequence=self.sequence,
                                                   pcm=base64.b64encode(pcm).decode()))['floor'])
                self.sequence += 1
                self.wait(lambda: adapter._floor is None or not adapter._floor.asking or adapter._floor.verdict is not None)
        return floors

    def wait(self, ready):
        for _ in range(400):
            if ready(): return
            time.sleep(.005)
        self.fail('timed out')

    def test_a_call_is_refused_when_hermes_has_no_local_voice(self):
        self.pocket.unlink()  # Hermes would answer with its online voice
        with self.assertRaisesRegex(ValueError, 'local voice is not ready'):
            adapter.control(dict(action='start', session_id=str(uuid.uuid4())))

    def test_an_audio_answer_says_while_the_caller_is_speaking(self):
        self.start()
        self.texts[:] = ['Hello there']
        self.feed((.5, 0))
        self.assertFalse(adapter._speaking)
        self.feed((.8, 2500))
        pcm = base64.b64encode(self.np.full(1600, 2500, dtype='<i2').tobytes()).decode()
        self.assertIs(adapter.control(dict(action='audio', session_id=self.capture, sequence=self.sequence, pcm=pcm))['speaking'], True)
        self.sequence += 1
        self.feed((4, 0))
        self.said(1)
        self.wait(lambda: not adapter._speaking)
        self.play(True, text='A long explanation that is still being spoken.')
        self.assertEqual(self.feed((.3, 1000))[-1], 'duck')
        answer = adapter.control(dict(action='audio', session_id=self.capture, sequence=self.sequence, pcm=pcm))
        self.assertIs(answer['speaking'], True)
        self.sequence += 1

    def play(self, enabled, **fields):
        return adapter.control(dict(action='playback', session_id=self.capture, enabled=enabled, **fields))['floor']

    def heard(self):
        return [payload for _sid, kind, payload in self.events if kind == 'voice.transcript']

    def said(self, count):
        self.wait(lambda: len(self.heard()) >= count)
        recorder = self.voice._continuous_recorder
        self.wait(lambda: recorder is None or self.voice._continuous_recorder is None or recorder.is_recording)
        self.assertEqual(len(self.heard()), count)

    def test_successive_turns_use_hermes_endpointing_and_live_text_and_the_stop_phrase_ends_the_call(self):
        self.start()
        adapter.control(dict(action='start', session_id=self.capture))
        with patch.object(adapter._provider, 'transcribe', side_effect=AssertionError('live text must be used')):
            # One short noise peak must reach neither transcription nor the processing UI.
            self.feed((.2, 0), (.1, 1000), (14.9, 0))
            self.wait(lambda: self.voice._continuous_no_speech_count == 1 and self.voice._continuous_recorder.is_recording)
            self.assertEqual(self.reads, [])
            self.assertFalse(any(kind == 'voice.status' and payload.get('state') == 'transcribing' for _s, kind, payload in self.events))
            for turn, text in enumerate(('Hello there', 'Another question', 'stop')):
                self.texts[:] = [text]
                self.feed((.8, 1000), (1.1, 0))
                self.said(turn + 1)
        self.assertEqual(self.heard(), [{'text': 'Hello there'}, {'text': 'Another question'}, {'stop_phrase': True, 'text': 'stop'}])
        self.assertEqual([kind for kind, _fields in self.told if kind != 'end'], ['warm', 'draft'] * 3)
        self.assertEqual(self.told[1], ('draft', {'text': 'Hello there'}))
        self.assertFalse(adapter.control(dict(action='status'))['active'])
        from hermes_cli.config import load_config
        self.assertEqual(load_config()['custom_user_setting'], 'preserve')
        self.assertFalse(load_config()['voice']['beep_enabled'])
        self.assertTrue(load_config()['stt']['streaming'])

    def test_live_partial_text_is_emitted_before_the_final_transcript(self):
        self.start()
        self.texts[:] = ['Hello there']
        self.feed((.8, 1000), (1.1, 0))
        self.said(1)
        partials = [payload for _sid, kind, payload in self.events if kind == 'voice.partial']
        self.assertTrue(partials, 'live text must reach the call client before the final transcript')
        self.assertTrue(all(isinstance(payload.get('text'), str) and payload['text'] for payload in partials))
        self.assertEqual(self.heard(), [{'text': 'Hello there'}])

    def test_interruption_lowers_pauses_and_stops_the_reply_keeps_every_word_and_the_call(self):
        self.start()
        self.play(True, text='A long explanation that is still being spoken.')
        self.texts[:] = ['Wait, the other one']
        floors = self.feed((1, 0), (1.2, 1000))
        self.assertEqual([floor for index, floor in enumerate(floors) if index == 0 or floors[index - 1] != floor],
                         ['play', 'duck', 'pause', 'stop'])
        self.assertEqual([kind for _s, kind, _p in self.events].count('voice.barge_in'), 1)
        self.assertEqual(self.play(False, heard='A long explanation'), 'play')
        self.assertIn(('heard', {'text': 'A long explanation'}), self.told)
        self.reads.clear()
        self.feed((.4, 1000), (1.1, 0))
        self.said(1)
        self.assertEqual(self.heard(), [{'text': 'Wait, the other one'}])
        # The last reading holds all 1.6 s of speech, including what caused the interruption.
        self.assertGreaterEqual(max(self.reads), int(1.6 * 16000))
        self.assertTrue(adapter.control(dict(action='status'))['active'], 'an interruption must not end the call')

    def test_listening_sounds_and_our_own_echo_let_the_reply_carry_on(self):
        self.start()
        self.play(True, text='The first option has a garden and a library.')
        for text in ('Mm-hmm.', 'has a garden and a library'):
            self.texts[:] = [text]
            floors = self.feed((.6, 1000), (.8, 0))
            self.assertIn('pause', floors)
            self.assertEqual(floors[-1], 'play', text)
        self.play(False)
        self.feed((1.5, 0))
        self.assertEqual(self.heard(), [])
        self.assertNotIn('voice.barge_in', [kind for _s, kind, _p in self.events])

    def test_parakeet_accepts_native_microphone_rates_without_changing_duration_or_source_audio(self):
        import math

        decoded = []
        class Decoder:
            def transcribe_file(self, path, **kwargs):
                with wave.open(path, 'rb') as audio:
                    rate = audio.getframerate()
                    channels = audio.getnchannels()
                    width = audio.getsampwidth()
                    frames = audio.getnframes()
                    samples = struct.unpack(f'<{frames * channels}h', audio.readframes(frames))
                    decoded.append((rate, channels, width, frames, max(map(abs, samples))))
                return 'microphone sample'
        provider = adapter._provider
        with patch.object(provider.engine, 'transcribe_file', Decoder().transcribe_file):
            for rate, channels in [(16000, 1), (48000, 1), (44100, 2)]:
                with self.subTest(rate=rate, channels=channels):
                    audio = self.home / f'microphone-{rate}-{channels}.wav'
                    samples = (int(math.sin(2 * math.pi * 440 * i / rate) * 12000) for i in range(rate))
                    pcm = b''.join(struct.pack('<h', sample) * channels for sample in samples)
                    with wave.open(str(audio), 'wb') as output:
                        output.setparams((channels, 2, rate, 0, 'NONE', 'not compressed'))
                        output.writeframes(pcm)
                    original = audio.read_bytes()
                    result = provider.transcribe(str(audio))
                    self.assertTrue(result['success'], result)
                    self.assertEqual(result['transcript'], 'microphone sample')
                    if rate == 16000:
                        self.assertEqual(decoded[-1][:4], (16000, 1, 2, 16000))
                    self.assertGreater(decoded[-1][4], .3 * 32768, 'speech amplitude must survive normalization')
                    self.assertEqual(audio.read_bytes(), original)

    def test_rejects_unknown_actions_capture_owners_and_unqualified_runtime_before_capture(self):
        for body in [dict(action='run', command='anything'), dict(action='start', session_id='bad')]:
            with self.assertRaises(ValueError): adapter.control(body)
        with patch.object(adapter, '_capture', str(uuid.uuid4())):
            with self.assertRaises(ValueError): adapter.control(dict(action='stop', session_id=str(uuid.uuid4())))
        with patch.object(adapter, 'HERMES_RELEASE', 'unqualified'):
            with self.assertRaisesRegex(ValueError, 'not qualified'):
                adapter.control(dict(action='start', session_id=str(uuid.uuid4())))
        self.assertFalse(self.voice.is_continuous_active())
        capture = str(uuid.uuid4())
        adapter.control(dict(action='stop', session_id=capture))
        with self.assertRaisesRegex(ValueError, 'cancelled'):
            adapter.control(dict(action='start', session_id=capture))

    def test_mute_discards_partial_audio_and_hangup_releases_the_recorder(self):
        self.start()
        rec = self.voice._continuous_recorder
        self.texts[:] = ['secret before mute']
        self.feed((.5, 1000))
        self.assertTrue(self.np.any(rec._frames[0]))
        self.assertTrue(adapter.control(dict(action='mute', session_id=self.capture, enabled=True))['muted'])
        self.assertEqual(rec._frames, [])
        self.feed((.5, 1000))
        self.assertFalse(self.np.any(rec._frames[0]), 'muted microphone samples must not be retained')
        adapter.control(dict(action='mute', session_id=self.capture, enabled=False))
        self.assertEqual(rec._frames, [])
        self.reads.clear()
        self.texts[:] = ['after unmute']
        self.feed((.8, 1000), (1.1, 0))
        self.said(1)
        self.assertLess(max(self.reads), int(1.8 * 16000), 'live text must not include the words before mute')
        with self.assertRaisesRegex(ValueError, 'out-of-order'):
            adapter.control(dict(action='audio', session_id=self.capture, sequence=0, pcm='AAAA'))
        adapter.control(dict(action='stop', session_id=self.capture))
        self.assertFalse(rec.is_recording)
        self.assertIsNone(self.voice._continuous_recorder)
        self.assertFalse(adapter.control(dict(action='status'))['active'])
        self.voice._rearm_after_turn(rec, lambda _state: None, 0)
        self.assertFalse(rec.is_recording, 'a late Hermes transcription callback must not reopen input after hang-up')


if __name__ == '__main__':
    unittest.main()
