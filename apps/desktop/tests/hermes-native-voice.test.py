"""Avatar's adapter against actual pinned Hermes recording/STT/TTS contracts.

Physical audio devices and model inference are substituted. Hermes performs its
real VAD callback/transcription dispatch, silence/stop handling and sentence
queue. Model inference is separately exercised by the optional local probe.
"""
import importlib.util
import json
import os
from pathlib import Path
import queue
import struct
import subprocess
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
                    if value['type'] == 'voice.transcript': voice._tts_playing.set()
                return True
            def close(self): pass
        transport = Transport()
        gateway.register_live_transport(transport)
        self.addCleanup(gateway.unregister_live_transport, transport)
        models_root = self.home / 'speech-models'
        parakeet = models_root / 'sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8'
        parakeet.mkdir(parents=True)
        for name in ('encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'):
            (parakeet / name).write_bytes(b'')
        (models_root / 'silero-vad').mkdir(parents=True)
        (models_root / 'silero-vad' / 'silero_vad.onnx').write_bytes(b'')
        (self.home / 'plugins' / 'assistant-native-conversation' / 'dashboard').mkdir(parents=True)
        (self.home / 'plugins' / 'assistant-native-conversation' / 'dashboard' / 'hermes_voice_stt.py').write_bytes(
            (Path(__file__).parents[1] / 'src-tauri/src/hermes_voice_stt.py').read_bytes())
        self.environment = patch.dict(os.environ, HERMES_HOME=str(self.home), HERMES_VOICE='0', HERMES_VOICE_TTS='0',
                                      HERMES_DISABLE_LAZY_INSTALLS='1', ASSISTANT_SPEECH_MODELS_ROOT=str(models_root))
        self.environment.start(); self.addCleanup(self.environment.stop)

        from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
        manager = PluginManager(scope_key=str(self.home))
        context = PluginContext(PluginManifest(name='avatar-local-voice', source='user', path=str(self.home)), manager)
        adapter.register(context)
        # Model inference is substituted at the provider boundary in this suite.
        available = patch.object(adapter._provider, 'is_available', return_value=True)
        available.start()
        self.addCleanup(available.stop)

    def test_uses_native_continuous_capture_across_turns_and_stops_without_sending_stop_text(self):
        # Engine inference is exercised separately; this provider boundary tests
        # dispatch and the real native continuous recorder, not model accuracy.
        provider = adapter._provider
        self.assertTrue(adapter.qualified())
        audio = self.home / 'take.wav'
        with wave.open(str(audio), 'wb') as output:
            output.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            output.writeframes(struct.pack('<h', 900) * 16000)
        from speech.voice.mode import AudioRecorder
        class Microphone(AudioRecorder):
            is_recording = False
            starts = 0
            def _ensure_stream(self): pass
            def start(self, on_silence_stop):
                self.starts += 1; self.is_recording = True; self.on_silence_stop = on_silence_stop
                # This fixture represents completed speech. Noise admission is
                # exercised through the real AudioRecorder below.
                self._has_spoken = True
            def stop(self):
                self.is_recording = False
                with wave.open(str(audio), 'wb') as output:
                    output.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                    output.writeframes(struct.pack('<h', 900) * 16000)
                return str(audio)
            def cancel(self):
                self.is_recording = False
            def shutdown(self):
                self.cancel()
        mic = Microphone()
        texts = iter(['Hello Teto', 'Another question', 'stop'])
        def transcribe(_path, **_kwargs):
            return dict(success=True, transcript=next(texts), provider=adapter.PROVIDER)
        with patch.object(provider, 'warm'), patch.object(provider, 'transcribe', transcribe), \
                patch.object(self.voice, 'create_audio_recorder', return_value=mic), \
                patch.object(self.voice, '_continuous_recorder', None):
            capture = str(uuid.uuid4())
            self.assertTrue(adapter.control(dict(action='start', session_id=capture))['active'])
            self.assertTrue(adapter.control(dict(action='start', session_id=capture))['active'])
            self.assertEqual(mic.starts, 1, 'duplicate start must not rearm capture')
            from hermes_constants import set_hermes_home_override, reset_hermes_home_override
            for profile, expected in [('assistant-companion', True), ('general-worker', False)]:
                token = set_hermes_home_override(self.home / 'profiles' / profile)
                try: self.assertEqual(self.gateway._voice_tts_enabled(), expected)
                finally: reset_hermes_home_override(token)
            # Prompt submission arms this separate native listener directly,
            # bypassing the TTS helper. It must not acquire a second input over
            # the continuous recorder (or escape mute).
            from speech.voice import mode as voice_mode
            second_input = threading.Event()
            with patch.object(voice_mode, 'full_duplex_listen', side_effect=lambda *_a, **_kw: second_input.set()):
                self.gateway._arm_barge_listener_if_enabled()
                self.gateway._arm_full_duplex_listener()
                self.assertFalse(second_input.wait(.1), 'one call must have one microphone owner')
            for _ in range(3): mic.on_silence_stop()
            self.assertEqual(mic.starts, 3, 'Hermes rearms each normal turn, never the stop phrase')
            self.assertFalse(adapter.control(dict(action='status'))['active'])
        transcripts = [(sid, payload) for sid, kind, payload in self.events if kind == 'voice.transcript']
        self.assertEqual(transcripts, [(capture, {'text': 'Hello Teto'}), (capture, {'text': 'Another question'}),
                                      (capture, {'stop_phrase': True, 'text': 'stop'})])
        from hermes_cli.config import load_config
        self.assertEqual(load_config()['custom_user_setting'], 'preserve')
        self.assertFalse(load_config()['voice']['beep_enabled'])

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
        with patch.object(provider, 'warm'), patch.object(provider.engine, 'transcribe_file', Decoder().transcribe_file):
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

    def test_selected_hermes_command_providers_speak_first_sentence_before_end_of_reply_and_release_both_guards(self):
        from hermes_cli.config import save_config
        from speech.synthesis import speaker as tts_tool_speaker
        from speech.voice import mode as voice_mode
        adapter._install_speaker_guard()
        adapter._capture = str(uuid.uuid4())
        for engine in ('omnivoice', 'pocket'):
            with self.subTest(engine=engine):
                # Real Hermes command execution and sentence pipeline; only
                # inference output and hardware playback are substitutes.
                writer = self.home / 'synthesize.py'
                import shlex
                args = [str(sys.executable), str(writer)]
                command = (subprocess.list2cmdline(args) if os.name == 'nt' else ' '.join(shlex.quote(value) for value in args)) + ' {output_path} {input_path}'
                save_config({'tts': {'provider': engine, 'streaming': {'min_len': 20}, 'providers': {engine: {
                    'type': 'command', 'command': command, 'output_format': 'wav', 'voice_compatible': False}}}}, merge_existing=True)
                played, release_first = threading.Event(), threading.Event()
                heard = []
                utterances = ['This first sentence should be spoken immediately.',
                              'This second sentence must wait for the first.',
                              'This final fragment has no terminal punctuation']
                # Record actual input at the external inference-command boundary;
                # Hermes still owns sentence extraction, synthesis and playback FIFO.
                writer.write_text("import sys,struct,wave\nfrom pathlib import Path\n"
                                  f"with Path({str(self.home / 'sentences.txt')!r}).open('a') as log: log.write(Path(sys.argv[2]).read_text()+'\\n')\n"
                                  "with wave.open(sys.argv[1],'wb') as w:\n w.setparams((1,2,24000,0,'NONE','not compressed'));w.writeframes(struct.pack('<h',900)*2400)\n")
                (self.home / 'sentences.txt').write_text('')
                def play(path):
                    with wave.open(path) as output: self.assertGreater(output.getnframes(), 0)
                    heard.append(path)
                    played.set()
                    if len(heard) == 1:
                        self.assertTrue(release_first.wait(10), 'test must release the first sentence')
                text, stop, done = queue.Queue(), threading.Event(), threading.Event()
                with patch.object(voice_mode, 'play_audio_file', play):
                    worker = threading.Thread(target=tts_tool_speaker.stream_tts_to_speaker, args=(text, stop, done))
                    worker.start()
                    text.put(utterances[0] + ' ')
                    try:
                        self.assertTrue(played.wait(10), 'first sentence must play while reply remains open')
                        text.put(utterances[1] + ' ')
                        text.put(utterances[2])
                        self.assertEqual(len(heard), 1, 'later sentences must not interrupt playback')
                        self.assertFalse(done.is_set())
                        self.assertFalse(self.voice._tts_playing.is_set())
                    finally:
                        text.put(None); release_first.set(); worker.join(10)
                    self.assertFalse(worker.is_alive())
                    self.assertEqual(len(heard), 3)
                    self.assertEqual((self.home / 'sentences.txt').read_text().splitlines(), utterances)
                    self.assertTrue(done.is_set()); self.assertTrue(self.voice._tts_playing.is_set())

        class ReadyQueue(queue.Queue):
            def __init__(self):
                super().__init__(); self.entered = threading.Event()
            def get(self, *args, **kwargs):
                self.entered.set(); return super().get(*args, **kwargs)
        old, new = ReadyQueue(), ReadyQueue()
        old_stop, old_done, new_stop, new_done = (threading.Event() for _ in range(4))
        first = threading.Thread(target=tts_tool_speaker.stream_tts_to_speaker, args=(old, old_stop, old_done))
        second = threading.Thread(target=tts_tool_speaker.stream_tts_to_speaker, args=(new, new_stop, new_done))
        first.start(); self.assertTrue(old.entered.wait(10))
        second.start(); self.assertTrue(new.entered.wait(10))
        try:
            old_stop.set(); old.put(None); first.join(10)
            self.assertTrue(old_done.is_set())
            self.assertFalse(self.voice._tts_playing.is_set(), 'a cancelled reply must not rearm capture over the next reply')
        finally:
            old.put(None); new.put(None); first.join(10); second.join(10)
        self.assertTrue(new_done.is_set()); self.assertTrue(self.voice._tts_playing.is_set())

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

    def test_mute_discards_partial_audio_and_hangup_releases_the_native_recorder(self):
        from speech.voice import mode as voice_mode
        import numpy as np
        capture = str(uuid.uuid4())
        rec = voice_mode.AudioRecorder()
        # Substitute only device acquisition. The real recorder and its audio
        # callback retain all buffering, VAD, speech detection and teardown.
        def open_slow_device():
            clock.return_value = 120  # CoreAudio startup consumed 20 seconds.
        with patch.object(voice_mode.AudioRecorder, '_ensure_stream', side_effect=open_slow_device), \
                patch.object(voice_mode, '_default_input_samplerate', return_value=48000), \
                patch.object(voice_mode.time, 'monotonic', return_value=100) as clock, \
                patch.object(adapter._provider, 'warm'), \
                patch.object(self.voice, 'create_audio_recorder', return_value=rec), \
                patch.object(self.voice, '_continuous_recorder', None):
            adapter.control(dict(action='start', session_id=capture))
            self.assertEqual(rec._sample_rate, 48000)
            self.assertEqual(rec._start_time, 120, 'device startup must not consume the speech wait budget')
            rec._on_audio_block(np, np.full((1600, 1), 900, dtype=np.int16))
            self.assertTrue(np.any(rec._frames[0]))
            self.assertTrue(adapter.control(dict(action='mute', session_id=capture, enabled=True))['muted'])
            self.assertEqual(rec._frames, [])
            rec._on_audio_block(np, np.full((1600, 1), 900, dtype=np.int16))
            self.assertFalse(np.any(rec._frames[0]), 'muted microphone samples must not be retained')
            self.assertFalse(adapter.control(dict(action='speaker', session_id=capture, enabled=False))['speaker'])
            self.assertTrue(self.voice._tts_playing.is_set(), 'silent replies must not block the next turn')
            adapter.control(dict(action='mute', session_id=capture, enabled=False))
            self.assertEqual(rec._frames, [])
            adapter.control(dict(action='stop', session_id=capture))
            self.assertFalse(rec.is_recording)
            self.assertIsNone(self.voice._continuous_recorder)
            self.assertFalse(adapter.control(dict(action='status'))['active'])
            self.voice._rearm_after_turn(rec, lambda _state: None, 0)
            self.assertFalse(rec.is_recording, 'a late Hermes transcription callback must not reopen input after hang-up')

    def test_remote_pcm_uses_real_hermes_vad_for_successive_turns_without_opening_host_microphone(self):
        import base64
        import numpy as np
        import sounddevice
        from speech.voice import mode as voice_mode
        capture = str(uuid.uuid4())
        transcripts = iter(['First spoken question', 'A follow-up question'])
        with patch.object(adapter._provider, 'warm'), \
                patch.object(adapter._provider, 'transcribe', side_effect=lambda *_args, **_kwargs: dict(success=True, transcript=next(transcripts))) as decode, \
                patch.object(voice_mode, '_import_audio', return_value=(sounddevice, np)), \
                patch.object(sounddevice, 'InputStream', side_effect=AssertionError('remote calls must not open host input')), \
                patch.object(voice_mode.time, 'monotonic', return_value=100) as clock:
            adapter.control(dict(action='start', session_id=capture, source='remote'))
            sequence = 0
            # One short noise peak used to satisfy stop()'s peak-only gate and
            # invoke Whisper after the no-speech timeout. Native sustained-
            # speech detection must keep it out of both STT and processing UI.
            for index in range(152):
                clock.return_value += .1
                samples = np.full(1600, 1000 if index == 2 else 0, dtype='<i2')
                adapter.control(dict(action='audio', session_id=capture, sequence=sequence,
                                     pcm=base64.b64encode(samples.tobytes()).decode()))
                sequence += 1
            for _ in range(200):
                if self.voice._continuous_no_speech_count == 1 and self.voice._continuous_recorder.is_recording: break
                time.sleep(.01)
            decode.assert_not_called()
            self.assertFalse(any(kind == 'voice.status' and payload.get('state') == 'transcribing'
                                 for _sid, kind, payload in self.events))
            # A full speech burst during remote TTS must not be transcribed
            # as a user turn. Resume capture on the same call after playback.
            def feed(count, voiced):
                nonlocal sequence
                for index in range(count):
                    clock.return_value += .1
                    samples = np.full(1600, 1000 if index < voiced else 0, dtype='<i2')
                    adapter.control(dict(action='audio', session_id=capture, sequence=sequence,
                                         pcm=base64.b64encode(samples.tobytes()).decode()))
                    sequence += 1

            adapter.control(dict(action='playback', enabled=True, session_id=capture))
            feed(23, 8)
            adapter.control(dict(action='playback', enabled=False, session_id=capture))
            decode.assert_not_called()
            for turn in range(2):
                # 800 ms speech plus at most 1.5 s of silence. A regression
                # to the old three-second endpoint never dispatches a turn.
                feed(23, 8)
                # The native VAD dispatches transcription off its audio callback.
                for _ in range(200):
                    heard = [payload['text'] for _sid, kind, payload in self.events if kind == 'voice.transcript']
                    if len(heard) > turn and self.voice._continuous_recorder.is_recording: break
                    time.sleep(.01)
                self.assertEqual(len(heard), turn + 1)
            self.assertEqual(heard, ['First spoken question', 'A follow-up question'])
            with self.assertRaisesRegex(ValueError, 'out-of-order'):
                adapter.control(dict(action='audio', session_id=capture, sequence=0, pcm='AAAA'))
            adapter.control(dict(action='stop', session_id=capture))


if __name__ == '__main__':
    unittest.main()
