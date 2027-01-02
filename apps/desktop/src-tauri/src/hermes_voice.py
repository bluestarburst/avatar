"""Qualified Avatar controls for Hermes' continuous recorder.

Every call, on this computer or a phone, sends echo-cancelled microphone audio
here and plays the reply itself. Hermes owns endpointing, rearming, silence
limits, stop phrases and transcription dispatch. hermes_voice_duplex.py decides
who has the floor while a reply plays. Transcripts enter the existing product
conversation delivery path; no capture, playback or agent loop lives here.
"""
import base64
import collections
import concurrent.futures
import contextlib
import importlib
import importlib.util
import json
import logging
import os
from pathlib import Path
import shutil
import threading
import tempfile
import time
import uuid
import wave

# The Hermes release this adapter is verified against. Equal to
# HERMES_NATIVE_QUALIFIED_VERSION in hermes_backend.rs.
HERMES_RELEASE = '1.0.0'
PROVIDER = 'avatar-parakeet'
DISPLAY_NAME = 'Local Parakeet (sherpa-onnx)'
_lock = threading.RLock()
_capture = None
_provider = None
_floor = None
_speaking = False        # The caller's current utterance has begun.
_floor_speech = None
_waiting = []
_stt = None
_muted = False
_speaker = True
_remote_playing = False
_audio_sequence = 0
_last_audio = 0.0
_spoken = collections.deque(maxlen=3)
_retired_captures = {}
_retired_lock = threading.Lock()


def qualified():
    try:
        from hermes_cli.version_info import get_version_info
        return get_version_info().base_version == HERMES_RELEASE
    except ImportError:
        return False


def _sibling(name):
    path = Path(__file__).with_name(name + '.py')
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None or not path.is_file():
        raise RuntimeError('Voice speech support is missing from this host build.')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _voice_stt():
    global _stt
    if _stt is None:
        _stt = _sibling('hermes_voice_stt')
    return _stt


def register(ctx):
    """Hermes STT provider backed by Parakeet Unified INT8 and host-managed Silero VAD."""
    global _provider
    from agent.transcription_provider import TranscriptionProvider, TranscriptionStreamSession
    stt = _voice_stt()

    class LiveSession(TranscriptionStreamSession):
        """Hermes' public live-transcription session over the same local model."""

        def __init__(self, engine):
            _set_speaking(False)
            self.utterance = stt.LiveUtterance(
                engine.transcribe_samples, _voiced, on_speech=self._begun, on_pause=lambda text: _tell_turn('draft', text=text))

        @staticmethod
        def _begun():
            _set_speaking(True)
            _tell_turn('warm')

        def push_audio(self, chunk):
            self.utterance.push(chunk)

        def partial_transcript(self):
            return self.utterance.text

        def finalize(self):
            _set_speaking(False)
            try:
                return dict(success=True, transcript=_said(self.utterance.finish()), provider=PROVIDER)
            except Exception:
                logging.getLogger(__name__).warning('Live Parakeet transcription failed', exc_info=True)
                return dict(success=False, transcript='', provider=PROVIDER, error='Live transcription failed.')

    class Parakeet(TranscriptionProvider):
        name = PROVIDER
        display_name = DISPLAY_NAME

        def __init__(self):
            self.engine = stt.ParakeetEngine()

        def is_available(self):
            return stt.is_available()

        def warm(self):
            self.engine.warm()

        @property
        def streaming_capable(self):
            return self.is_available()

        def open_stream_session(self, *, language=None, prompt=None):
            return LiveSession(self.engine)

        def transcribe(self, file_path, *, model=None, language=None, **extra):
            try:
                with contextlib.ExitStack() as cleanup:
                    normalized = file_path
                    try:
                        with wave.open(str(file_path), 'rb') as audio:
                            compatible = (audio.getsampwidth() == 2 and audio.getnchannels() in (1, 2))
                    except (wave.Error, EOFError):
                        compatible = False
                    if not compatible:
                        from speech.transcription.audio import _find_ffmpeg_binary, _run_quiet
                        ffmpeg = _find_ffmpeg_binary()
                        if not ffmpeg:
                            raise RuntimeError('FFmpeg is required for microphone audio normalization')
                        directory = cleanup.enter_context(tempfile.TemporaryDirectory(prefix='avatar-stt-'))
                        normalized = str(Path(directory) / 'input.wav')
                        _run_quiet([ffmpeg, '-y', '-i', str(file_path), '-vn', '-ac', '1',
                                    '-ar', '16000', '-c:a', 'pcm_s16le', normalized], timeout=60)
                    text = self.engine.transcribe_file(normalized, language=language)
                return dict(success=True, transcript=_said(text), provider=self.name)
            except Exception:
                logging.getLogger(__name__).warning('Local Parakeet transcription failed', exc_info=True)
                return dict(success=False, transcript='', provider=self.name,
                            error='Local Parakeet transcription failed. Check voice setup and retry.')

    if _provider is None:
        _provider = Parakeet()
    ctx.register_transcription_provider(_provider)
    _register_pocket_tts(ctx)


POCKET_TTS_NAME = 'pocket'
POCKET_TTS_CONFIG = 'assistant-pocket-tts.json'
# Pocket's model rate (pocket-tts 3.3.0). Every streamed header is checked against it.
POCKET_SAMPLE_RATE = 24000
_pocket_helper_module = None
_pocket_voice = None  # registered with Hermes


def _pocket_home():
    """Profile-scoped home when Hermes set one for this speak-stream, else the process home.

    ``os.environ['HERMES_HOME']`` stays the gateway's launch home. speak-stream binds the
    requested profile with ``get_hermes_home()``, and Pocket's runtime file lives there.
    """
    try:
        from hermes_constants import get_hermes_home
    except ImportError:
        return os.environ.get('HERMES_HOME') or None
    return str(get_hermes_home())


def _pocket_settings():
    """Speech runtime paths written by hermes_tts.py configure, or None when absent."""
    home = _pocket_home()
    if not home:
        return None
    try:
        settings = json.loads((Path(home) / POCKET_TTS_CONFIG).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    if not isinstance(settings, dict) or not settings.get('root') or not settings.get('python'):
        return None
    return settings


def _pocket_helper(root):
    """The speech helper module from the installed runtime; it owns the socket protocol."""
    global _pocket_helper_module
    if _pocket_helper_module is None:
        path = Path(root) / 'omnivoice_provider.py'
        spec = importlib.util.spec_from_file_location('assistant_omnivoice_provider', path)
        if spec is None or spec.loader is None:
            raise RuntimeError('Pocket speech helper is missing from this voice install.')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _pocket_helper_module = module
    return _pocket_helper_module


def _register_pocket_tts(ctx):
    """Pocket as Hermes' streaming TTS provider. Hermes' own speech path calls it.

    A failure here leaves speech unconfigured for Pocket. It must not block STT.
    """
    register_tts = getattr(ctx, 'register_tts_provider', None)
    if register_tts is None:
        return
    try:
        from agent.tts_provider import TTSProvider
    except ImportError:
        return

    class PocketTTS(TTSProvider):
        name = POCKET_TTS_NAME
        display_name = 'Pocket TTS (Avatar)'
        streams_pcm = True
        stream_sample_rate = POCKET_SAMPLE_RATE

        def _runtime(self):
            settings = _pocket_settings()
            if settings is None:
                raise RuntimeError('Pocket speech is not configured for this profile.')
            return _pocket_helper(settings['root']), settings['python']

        def is_available(self):
            settings = _pocket_settings()
            if settings is None:
                return False
            root = Path(settings['root'])
            return (Path(settings['python']).is_file() and (root / 'omnivoice_provider.py').is_file()
                    and (root / 'reference.json').is_file())

        def warm(self):
            helper, python = self._runtime()
            helper.request({'operation': 'prepare'}, python)

        def release(self):
            pass

        def synthesize(self, text, output_path, *, voice=None, model=None, speed=None, format='mp3', **extra):
            # Whole-file renders are always WAV; the returned path is the file Hermes uses.
            helper, python = self._runtime()
            output = Path(output_path).with_suffix('.wav').absolute()
            result = helper.request({'operation': 'generate', 'text': text,
                                     'speed': float(speed or 1), 'output': str(output)}, python)
            return str(result['file_path'])

        def stream(self, text, *, voice=None, model=None, format='opus', speed=None, **extra):
            # Validated before returning the iterator, so Hermes can fall back to
            # synthesize() on NotImplementedError.
            if format != 'pcm':
                raise NotImplementedError('Pocket streams PCM only.')
            if speed not in (None, 1, 1.0):
                raise NotImplementedError('Pocket streams at speed 1 only.')
            helper, python = self._runtime()
            return self._pcm(helper, python, text)

        def _pcm(self, helper, python, text):
            for kind, value in helper.stream({'text': text}, python):
                if kind == 'header':
                    if value.get('sampleRate') != POCKET_SAMPLE_RATE:
                        raise RuntimeError('Pocket returned an unexpected sample rate.')
                else:
                    yield value

    global _pocket_voice
    try:
        voice = PocketTTS()
        register_tts(voice)
        _pocket_voice = voice
    except Exception:
        logging.getLogger(__name__).warning('Pocket TTS registration failed', exc_info=True)


def _local_voice_ready(config):
    """Whether Hermes can speak with the selected local engine: a command, or Pocket's plugin voice."""
    tts = config.get('tts') or {}
    engine = tts.get('provider')
    if ((tts.get('providers') or {}).get(engine) or {}).get('command'):
        return True
    return engine == 'pocket' and _pocket_voice is not None and _pocket_voice.is_available()


_prewarm_started = False


def _start_prewarm():
    """Prewarm once per serving process, when the desktop first asks for voice status.

    Registration runs in every process that discovers plugins (CLI commands and the
    speech helper too), so loading the recognizer there would waste memory.
    """
    global _prewarm_started
    if _prewarm_started or _provider is None:
        return False
    _prewarm_started = True
    threading.Thread(target=_prewarm, args=(_provider,), name='avatar-parakeet-prewarm', daemon=True).start()
    return True


def _prewarm(provider):
    """Load the engine in the background so the first call does not pay for it.

    control() waits on the same engine lock, so a call that starts while this is
    loading shares that load. A failure is logged and leaves the engine unloaded,
    so the next call retries it.
    """
    try:
        if provider.is_available():
            provider.warm()
        return True
    except Exception:
        logging.getLogger(__name__).warning('Local Parakeet prewarm failed', exc_info=True)
        return False


# Hermes drops "Okay", "Thank you" and "Bye" as guesses Whisper makes from
# silence. Parakeet makes none, and a caller's short answer must arrive. This
# invisible mark keeps Hermes' filter from matching; transcript() removes it.
_REAL_WORDS = '\u2060'


def _said(text):
    from speech.voice_mode_transcript import is_voice_stop_phrase, is_whisper_hallucination
    if text.strip() and is_whisper_hallucination(text) and not is_voice_stop_phrase(text):
        return text + _REAL_WORDS
    return text


def _voiced():
    """Whether the block Hermes' recorder is taking now holds speech."""
    from hermes_cli import voice
    return bool(getattr(voice._continuous_recorder, 'voiced', False))


def _call_audio(recorder):
    """Hermes' recorder for call audio: only its input and its ear change.

    Hermes treats loudness as speech, so a short "yes" or a whisper was never
    confirmed and a noisy room never ended a turn. Silero answers that question
    here; Hermes still decides when a turn starts and ends. Time is counted in
    samples because call audio can arrive in bursts.
    """

    class CallAudio(recorder):
        def __init__(self):
            super().__init__()
            self._min_speech_duration = 0.1     # Silero already rejects clicks.
            self._speech = _voice_stt().SpeechGate(silence=0.1)
            self._samples = 0
            self.voiced = False

        def _reset_detection_state(self):
            super()._reset_detection_state()
            speech = getattr(self, '_speech', None)
            if speech is not None:
                speech.reset()
            self._samples = 0

        def _on_audio_block(self, np, indata):
            self.voiced = self._speech(indata.reshape(-1))
            self._samples += len(indata)
            super()._on_audio_block(np, indata)

        def _heard(self, now):
            level = self._silence_threshold + 1 if self.voiced else 0
            return level, self._start_time + self._samples / 16000

        def _track_speech(self, rms, now):
            super()._track_speech(*self._heard(now))

        def _should_auto_stop(self, rms, now):
            level, now = self._heard(now)
            if self.voiced and not self._has_spoken:
                return False                    # Someone began as the wait ran out.
            waiting = self._silence_start
            ended = super()._should_auto_stop(level, now)
            if self._silence_start and not waiting:
                self._silence_start -= 0.2      # Silero reports the last word's end this late.
            return ended

        def stop(self):
            # An empty wait must not reach STT; quiet words must.
            if not self._has_spoken:
                self.cancel()
                return None
            self._peak_rms = max(self._peak_rms, self._silence_threshold)
            return super().stop()

    return CallAudio


def _set_speaking(value):
    global _speaking
    _speaking = value


def _tell_turn(kind, **fields):
    """Send the caller's progress to the conversation profile's turn plugin.

    The model turn runs in Hermes' gateway process, not this one. This is only a
    head start: a missing or closed listener changes nothing about the call.
    """
    if _capture is None:
        return
    message = json.dumps(dict(fields, kind=kind)).encode('utf-8')

    def send():
        try:
            from multiprocessing.connection import Client
            from hermes_constants import get_process_hermes_home
            home = Path(get_process_hermes_home()).resolve()
            if home.parent.name != 'profiles':
                home = home / 'profiles' / 'assistant-companion'
            door = json.loads((home / 'runtime' / 'assistant-voice-turn.json').read_text(encoding='utf-8'))
            with Client(door['address'], authkey=bytes.fromhex(door['key'])) as turn:
                turn.send_bytes(message)
        except Exception as error:
            logging.getLogger(__name__).debug('voice turn head start not delivered: %s', type(error).__name__)
    _turn_mail.submit(send)


_turn_mail = concurrent.futures.ThreadPoolExecutor(1, thread_name_prefix='avatar-voice-turn')


def _new_floor():
    """Floor control for one call: Silero for speech, Parakeet for the words."""
    import numpy as np
    engine = _provider.engine

    def transcribe(samples):
        try:
            return engine.transcribe_samples(samples.astype('float32') / 32768.0)
        except Exception:
            logging.getLogger(__name__).warning('Interruption check could not read the words', exc_info=True)
            return None

    def run(work, done):
        threading.Thread(target=lambda: done(work()), name='avatar-voice-floor', daemon=True).start()

    return _sibling('hermes_voice_duplex').Floor(
        np, _voice_stt().SpeechGate(), transcribe, lambda: list(_spoken), run)


def _hear(capture, gateway, rec, samples):
    """Pass one microphone block through floor control into Hermes' recorder."""
    import numpy as np
    if _muted:
        blocks, adopted = [np.zeros_like(samples)], False
    else:
        before = _floor.floor
        blocks, adopted = _floor.feed(samples)
        if _floor.floor != before:
            logging.getLogger(__name__).info('Call floor: %s to %s after %.1fs of speech, level %d of %d',
                                             before, _floor.floor, _floor.run_length / 16000, _floor.level, _floor.caller)
        if _floor.floor == 'stop' and before != 'stop':
            _barge_in(capture, gateway)
    # Hermes is briefly deaf while it rearms between turns. Keep those blocks,
    # so the first words of the next sentence are not lost.
    _waiting.extend((block, adopted) for block in blocks)
    if not rec.is_recording:
        while sum(len(block) for block, held in _waiting if not held) > 2 * 16000:
            _waiting.pop(next(i for i, (_block, held) in enumerate(_waiting) if not held))
        return
    pending, _waiting[:] = list(_waiting), []
    for block, _held in pending:
        rec._on_audio_block(np, block.reshape(-1, 1))


def discord_control(body):
    """Prepare native gateway speech, without joining a call or enabling recording.

    Discord's /voice commands retain ownership of call consent, routing and
    per-speaker authorization. The speech engine is shared with Voice settings.
    """
    if not isinstance(body, dict) or set(body) != {'action'} or body['action'] not in {'status', 'prepare'}:
        raise ValueError('Invalid Discord voice operation')
    from hermes_cli.config import load_config, save_config
    stt = _voice_stt()
    config = load_config()
    engine = (config.get('tts') or {}).get('provider')
    issues = []
    if not qualified():
        issues.append('This Hermes release is not qualified for local voice.')
    if _provider is None or not _provider.is_available():
        issues.append('Local Parakeet dependencies need host preparation and a restart.')
    for dependency in ('discord', 'nacl', 'davey'):
        if importlib.util.find_spec(dependency) is None:
            issues.append('Hermes Discord voice dependencies need host preparation and a restart.')
            break
    from plugins.platforms.discord.ffmpeg_utils import resolve_ffmpeg_executable
    if not shutil.which(resolve_ffmpeg_executable()):
        issues.append('Install FFmpeg on this host for Discord audio.')
    try:
        import ctypes.util
        import discord.opus
        if not discord.opus.is_loaded():
            opus = ctypes.util.find_library('opus')
            if opus:
                discord.opus.load_opus(opus)
        if not discord.opus.is_loaded():
            issues.append('Install Opus on this host for Discord voice playback.')
    except (ImportError, OSError):
        issues.append('Opus is unavailable for Discord voice playback.')
    if engine not in {'omnivoice', 'pocket'} or not _local_voice_ready(config):
        issues.append('Prepare OmniVoice or Pocket TTS in Voice settings first.')
    if body['action'] == 'prepare':
        if issues:
            raise ValueError(' '.join(issues))
        _provider.warm()
        save_config({'stt': {'enabled': True, 'provider': PROVIDER}}, merge_existing=True)
        config = load_config()
    prepared = not issues and (config.get('stt') or {}).get('provider') == PROVIDER and (config.get('stt') or {}).get('enabled') is True and stt.models_ready()
    return dict(prepared=prepared, provider=engine if engine in {'omnivoice', 'pocket'} else None,
                stt=DISPLAY_NAME, issues=issues)


def _install_voice_events():
    # Capture IDs are not agent sessions. Native write_json would otherwise
    # send their callbacks to stdio (the host log), not its WebSocket clients.
    # Use Hermes' existing global event fanout, with a bounded product envelope.
    from tui_gateway import server
    if getattr(server._voice_emit, '_avatar_voice_events', False):
        return
    native = server._voice_emit
    def emit(kind, payload=None):
        if _capture is not None and server._voice_event_sid == _capture:
            return server._broadcast_global_event('assistant.voice',
                dict(sessionId=_capture, type=kind, payload=payload or {}))
        return native(kind, payload)
    emit._avatar_voice_events = True
    server._voice_emit = emit


def _barge_in(capture, gateway):
    """The caller took the floor. The client is told with its audio reply; the
    desktop cancels the reply still being written. The call itself goes on."""
    if _capture == capture:
        gateway._broadcast_global_event('assistant.voice',
                                        dict(sessionId=capture, type='voice.barge_in', payload={}))


def control(body):
    global _capture, _muted, _speaker, _remote_playing, _audio_sequence, _last_audio, _floor
    if (not isinstance(body, dict)
            or set(body) - {'action', 'session_id', 'enabled', 'sequence', 'pcm', 'heard', 'text'}
            or body.get('action') not in {'status', 'start', 'stop', 'mute', 'speaker', 'audio', 'playback'}
            or (body.get('action') in {'mute', 'speaker', 'playback'} and type(body.get('enabled')) is not bool)
            or any(not isinstance(body.get(key, ''), str) or len(body.get(key, '')) > 8000 for key in ('heard', 'text'))):
        raise ValueError('Invalid native voice operation')
    if body['action'] != 'audio' and not qualified():
        raise ValueError('This Hermes version is not qualified for Avatar continuous voice')
    from hermes_cli import voice
    from tui_gateway import server as gateway
    from hermes_cli.config import load_config, save_config
    # A stop may arrive while the start request is downloading/warming models.
    # Fence that capture before waiting for the voice lock, so it cannot acquire
    # a microphone after the user has cancelled preparation.
    if body['action'] == 'stop':
        capture = body.get('session_id')
        if not isinstance(capture, str) or str(uuid.UUID(capture)) != capture:
            raise ValueError('Invalid voice capture identity')
        with _retired_lock:
            _retired_captures[capture] = None
            if len(_retired_captures) > 2048:
                _retired_captures.pop(next(iter(_retired_captures)))
    if body['action'] in ('status', 'start'):
        _start_prewarm()  # the desktop asks for status as soon as Hermes is ready
    with _lock:
        active = _capture is not None and voice.is_continuous_active() and gateway._voice_mode_enabled()
        if body['action'] == 'status':
            return dict(active=active, sessionId=_capture if active else None, stt=PROVIDER,
                        muted=_muted, speaker=_speaker,
                        available=_provider is not None and _provider.is_available())
        capture = body.get('session_id')
        if not isinstance(capture, str) or str(uuid.UUID(capture)) != capture:
            raise ValueError('Invalid voice capture identity')
        if body['action'] == 'audio':
            if not active or _capture != capture:
                raise ValueError('This call no longer owns the microphone')
            sequence, pcm = body.get('sequence'), body.get('pcm')
            if type(sequence) is not int or sequence != _audio_sequence or not isinstance(pcm, str) or len(pcm) > 22000:
                raise ValueError('Invalid or out-of-order call audio')
            try:
                data = base64.b64decode(pcm, validate=True)
            except ValueError:
                raise ValueError('Invalid call audio') from None
            if not data or len(data) % 2 or len(data) > 16000:
                raise ValueError('Invalid call audio size')
            _audio_sequence += 1
            _last_audio = time.monotonic()
            import numpy as np
            rec = voice._continuous_recorder
            if rec is not None:
                samples = np.frombuffer(data, dtype='<i2')
                for start in range(0, len(samples), 1600):
                    _hear(capture, gateway, rec, samples[start:start + 1600])
            # Words over a reply count from the moment it is lowered, before they are judged.
            return dict(active=True, sessionId=capture, muted=_muted, speaker=_speaker, floor=_floor.floor,
                        speaking=_speaking or _floor.floor != 'play')
        if body['action'] == 'playback':
            if not active or _capture != capture:
                raise ValueError('This call no longer owns playback')
            _remote_playing = body['enabled']
            if _remote_playing and body.get('text'):
                _spoken.append(body['text'])  # What our own echo would say.
            before = _floor.floor
            _floor.set_playing(_remote_playing)
            if _floor.floor == 'stop' and before != 'stop':
                _barge_in(capture, gateway)
            if body.get('heard'):
                _tell_turn('heard', text=body['heard'])
            return dict(active=True, floor=_floor.floor)
        if body['action'] in {'mute', 'speaker'}:
            if not active or _capture != capture:
                raise ValueError('This call no longer owns the microphone')
            if body['action'] == 'mute':
                _muted = body['enabled']
                _floor.reset()  # Pre-mute speech must not count toward an interruption.
                _waiting.clear()
                rec = voice._continuous_recorder
                if rec is not None:
                    # Discard the partial utterance; unmute must never submit
                    # words captured before mute. Hermes retains all VAD logic.
                    with rec._lock:
                        rec._frames = []
                        rec._reset_detection_state()
                        rec._start_time = time.monotonic()
                        rec._peak_rms = 0
                    # The live transcript also holds those words: start a new one.
                    live = rec._detach_live()
                    if live is not None:
                        live.cancel()
                        rec._open_live_session(16000)
            else:
                _speaker = body['enabled']
            return dict(active=True, sessionId=capture, muted=_muted, speaker=_speaker)
        if body['action'] == 'stop':
            if _capture != capture:
                if _capture is None and not voice.is_continuous_active() and not gateway._voice_mode_enabled():
                    return dict(active=False)
                raise ValueError('Another voice capture owns the microphone')
            gateway._end_voice_chat(stop_loop=True, stop_tts=True)
            if _capture == capture:
                gateway._vr_on_status('idle')
            _release_capture(capture)
            return dict(active=False)
        if voice.is_continuous_active() or gateway._voice_mode_enabled():
            if active and _capture == capture:
                return dict(active=True, sessionId=capture, stt=PROVIDER)
            raise ValueError('Hermes already owns an active voice session. Stop it before starting another.')
        if capture in _retired_captures:
            raise ValueError('This voice start was cancelled')
        if _provider is None or not _provider.is_available():
            raise ValueError('Local Parakeet needs Hermes dependency preparation and a host restart.')
        config = load_config()
        if (config.get('tts') or {}).get('provider') not in {'omnivoice', 'pocket'}:
            raise ValueError('Select and prepare OmniVoice or Pocket TTS before starting voice mode.')
        # Hermes speaks with its online default when it has not loaded this voice.
        if not _local_voice_ready(config):
            raise ValueError('The local voice is not ready. Prepare it in Voice settings, or restart Avatar.')
        from speech.wake_word.listener import is_listening
        if is_listening():
            raise ValueError('Pause wake-word listening before starting continuous voice.')
        save_config({'stt': {'enabled': True, 'provider': PROVIDER, 'streaming': True},
                     'voice': {'beep_enabled': False}}, merge_existing=True)
        _provider.warm()
        _floor = _new_floor()
        _waiting.clear()
        _spoken.clear()
        if capture in _retired_captures:
            raise ValueError('This voice start was cancelled')
        _install_voice_events()
        with gateway._voice_sid_lock:
            gateway._voice_event_sid = capture
        _capture = capture
        _muted, _speaker = False, True
        _remote_playing, _audio_sequence, _last_audio = False, 0, time.monotonic()
        os.environ['HERMES_VOICE'] = '1'
        gateway._set_voice_tts(False)  # The client plays every reply; see hermes_voice_duplex.
        voice.set_voice_busy_probe(lambda: _muted or _remote_playing or gateway._any_session_running())
        from speech.voice.mode import AudioRecorder

        class CallRecorder(_call_audio(AudioRecorder)):
            """Owned by this capture, so a late callback cannot rearm it."""

            def start(self, *args, **kwargs):
                # A silence/transcription callback may finish after hang-up.
                # Fence native rearming with the same capture owner as Stop.
                with _lock:
                    if _capture == capture and gateway._voice_mode_enabled():
                        return super().start(*args, **kwargs)

            def _ensure_stream(self):
                self._sample_rate = 16000

        voice._continuous_recorder = CallRecorder()

        def partial(text):
            if _capture == capture and not _muted and gateway._voice_mode_enabled():
                gateway._voice_emit('voice.partial', {'text': text})

        def transcript(text):
            if _capture == capture and not _muted and gateway._voice_mode_enabled():
                gateway._vr_transcript({'text': text.replace(_REAL_WORDS, '')})

        def ended(**payload):
            gateway._end_voice_chat(stop_loop=False, stop_tts=True)
            gateway._vr_transcript(payload)

        def status(value):
            if _capture != capture:
                return
            if value == 'transcribing':
                rec = voice._continuous_recorder
                if rec is not None and not getattr(rec, '_has_spoken', True):
                    return  # Hermes' no-speech timer is not a speech turn.
            if value == 'idle':
                gateway._end_voice_chat(stop_loop=False, stop_tts=True)
            gateway._vr_on_status(value)
            if value == 'idle':
                _release_capture(capture)

        cfg = gateway._voice_cfg_dict()
        number = gateway._voice_cfg_number
        try:
            if capture in _retired_captures:
                raise ValueError('This voice start was cancelled')
            started = voice.start_continuous(
                on_transcript=transcript, on_status=status,
                on_silent_limit=lambda: ended(no_speech_limit=True),
                on_stop_phrase=lambda text: ended(stop_phrase=True, text=text),
                on_partial=partial,
                silence_threshold=number(cfg.get('silence_threshold'), 200),
                silence_duration=number(cfg.get('silence_duration'), 0.9),
                max_recording_seconds=number(cfg.get('max_recording_seconds'), 120.0),
                auto_restart=True)
            if not started:
                raise ValueError('Hermes could not acquire the microphone')

            def expire():
                # This is the microphone consent lease, not a peer retry
                # or connection owner. Lost clients cannot leave a call on.
                while _capture == capture:
                    time.sleep(1)
                    if _capture == capture and time.monotonic() - _last_audio > 15:
                        control(dict(action='stop', session_id=capture))
                        return
            threading.Thread(target=expire, name='avatar-call-mic-lease', daemon=True).start()
        except Exception:
            gateway._end_voice_chat(stop_loop=True, stop_tts=True)
            _release_capture(capture)
            raise
        return dict(active=True, sessionId=capture, stt=PROVIDER, muted=False, speaker=True)


def _release_capture(capture):
    global _capture, _floor
    if _capture != capture:
        return
    from hermes_cli import voice
    rec = voice._continuous_recorder
    if rec is not None:
        rec.shutdown()
        voice._continuous_recorder = None
    _tell_turn('end')
    _capture = _floor = None
    _waiting.clear()
    _spoken.clear()
