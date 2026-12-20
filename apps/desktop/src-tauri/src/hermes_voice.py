"""Qualified Avatar controls for Hermes' continuous recorder and speaker.

No capture, VAD, sentence queue, playback worker or agent loop lives here.
Transcripts enter the existing product conversation delivery path. Hermes owns
rearming, silence limits, stop phrases, transcription and streaming speech.
"""
import base64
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
DISPLAY_NAME = 'Local Parakeet Ultra (sherpa-onnx)'
_lock = threading.RLock()
_capture = None
_provider = None
_barge_monitor = None
_stt = None
_muted = False
_speaker = True
_remote = False
_remote_playing = False
_audio_sequence = 0
_last_audio = 0.0
_echo_cancelled = False
_barge_speech_samples = 0
_retired_captures = {}
_retired_lock = threading.Lock()
# Remote speech must persist this long before it interrupts playback, so a
# backchannel ("mm-hmm") does not cut off a reply.
BARGE_CONFIRM_SECONDS = 0.4


def qualified():
    try:
        from hermes_cli.version_info import get_version_info
        return get_version_info().base_version == HERMES_RELEASE
    except ImportError:
        return False


def _voice_stt():
    global _stt
    if _stt is None:
        path = Path(__file__).with_name('hermes_voice_stt.py')
        spec = importlib.util.spec_from_file_location('hermes_voice_stt', path)
        if spec is None or spec.loader is None:
            raise RuntimeError('Voice speech support is missing from this host build.')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _stt = module
    return _stt


def register(ctx):
    """Hermes STT provider backed by Parakeet Ultra INT8 and host-managed Silero VAD."""
    global _provider
    from agent.transcription_provider import TranscriptionProvider
    stt = _voice_stt()

    class ParakeetUltra(TranscriptionProvider):
        name = PROVIDER
        display_name = DISPLAY_NAME

        def __init__(self):
            self.engine = stt.ParakeetEngine()

        def is_available(self):
            return stt.is_available()

        def warm(self):
            self.engine.warm()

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
                return dict(success=True, transcript=text, provider=self.name)
            except Exception:
                logging.getLogger(__name__).warning('Local Parakeet transcription failed', exc_info=True)
                return dict(success=False, transcript='', provider=self.name,
                            error='Local Parakeet transcription failed. Check voice setup and retry.')

    if _provider is None:
        _provider = ParakeetUltra()
    ctx.register_transcription_provider(_provider)
    _register_pocket_tts(ctx)


POCKET_TTS_NAME = 'pocket'
POCKET_TTS_CONFIG = 'assistant-pocket-tts.json'
# Pocket's model rate (pocket-tts 3.3.0). Every streamed header is checked against it.
POCKET_SAMPLE_RATE = 24000
_pocket_helper_module = None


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

    try:
        register_tts(PocketTTS())
    except Exception:
        logging.getLogger(__name__).warning('Pocket TTS registration failed', exc_info=True)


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


def _echo_safe_barge_active(capture):
    """Whether remote speech may interrupt playback on this capture.

    Only a client that declared echo cancellation gets this. Mute, hang-up and
    any other owner of the capture always win.
    """
    return (_capture == capture and _echo_cancelled and _remote and _remote_playing
            and not _muted and _barge_monitor is not None)


def _echo_safe_barge(capture, gateway, voice, rate, flat):
    """Interrupt remote playback only after sustained speech, never on a blip."""
    global _barge_speech_samples
    speaking = _barge_monitor.speech_active(flat, rate)
    _barge_speech_samples = _barge_speech_samples + len(flat) if speaking else 0
    if _barge_speech_samples >= rate * BARGE_CONFIRM_SECONDS:
        _barge_speech_samples = 0
        _barge_in(capture, gateway, voice)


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
    if engine not in {'omnivoice', 'pocket'} or not (config.get('tts', {}).get('providers', {}).get(engine) or {}).get('command'):
        issues.append('Prepare OmniVoice or Pocket TTS in Voice settings first.')
    if body['action'] == 'prepare':
        if issues:
            raise ValueError(' '.join(issues))
        _provider.warm()
        save_config({'stt': {'enabled': True, 'provider': PROVIDER, 'streaming': False}}, merge_existing=True)
        config = load_config()
    prepared = not issues and (config.get('stt') or {}).get('provider') == PROVIDER and (config.get('stt') or {}).get('enabled') is True and stt.models_ready()
    return dict(prepared=prepared, provider=engine if engine in {'omnivoice', 'pocket'} else None,
                stt=DISPLAY_NAME, issues=issues)


def _install_speaker_guard():
    """Bridge the native gateway speaker's completion to its continuous recorder.

    The pinned gateway gives the speaker a separate done event; the recorder
    waits on hermes_cli.voice._tts_playing. Use that native feedback guard while
    our continuous capture owns the microphone. Keep the gateway's own event
    as well, so its full-duplex listener retains correct pending-audio evidence.
    """
    from speech.synthesis import speaker as tts_tool_speaker
    from tui_gateway import server
    if not getattr(server._arm_full_duplex_listener, '_avatar_call', False):
        native_arm = server._arm_full_duplex_listener
        def arm():
            # The continuous recorder owns this chained call's microphone.
            # A second native full-duplex listener would bypass mute and compete
            # with it for CoreAudio. Other Hermes surfaces keep native behavior.
            if _capture is None:
                return native_arm()
        arm._avatar_call = True
        server._arm_full_duplex_listener = arm
    if not getattr(server._voice_tts_enabled, '_avatar_voice_profile', False):
        native_enabled = server._voice_tts_enabled
        def enabled():
            from hermes_cli import voice
            if _capture is not None and voice.is_continuous_active():
                from hermes_constants import get_hermes_home, get_process_hermes_home
                main = Path(get_process_hermes_home()).resolve() / 'profiles/assistant-companion'
                if Path(get_hermes_home()).resolve() != main:
                    return False  # Worker turns must not speak or cut the companion's audio.
            return native_enabled()
        enabled._avatar_voice_profile = True
        server._voice_tts_enabled = enabled
    if getattr(tts_tool_speaker.stream_tts_to_speaker, '_avatar_voice_guard', False):
        return
    native = tts_tool_speaker.stream_tts_to_speaker

    def speak(text_queue, stop_event, done, *args, **kwargs):
        from hermes_cli import voice
        if _capture is None:
            return native(text_queue, stop_event, done, *args, **kwargs)
        capture = _capture
        class CaptureDone:
            def clear(self):
                if _capture == capture and not stop_event.is_set():
                    voice._tts_playing.clear()
            def set(self):
                if _capture == capture and not stop_event.is_set():
                    voice._tts_playing.set()
        try:
            # A cancelled pipeline can finish after the next turn starts. Its
            # completion must never rearm capture over the new spoken reply.
            return native(text_queue, stop_event, CaptureDone(), *args, **kwargs)
        finally:
            done.set()

    speak._avatar_voice_guard = True
    tts_tool_speaker.stream_tts_to_speaker = speak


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


def _barge_in(capture, gateway, voice):
    gateway._end_voice_chat(stop_loop=False, stop_tts=True)
    voice._tts_playing.set()
    if _capture == capture:
        gateway._broadcast_global_event('assistant.voice',
                                        dict(sessionId=capture, type='voice.barge_in', payload={}))


def control(body):
    global _capture, _muted, _speaker, _remote, _remote_playing, _audio_sequence, _last_audio, _barge_monitor
    global _echo_cancelled, _barge_speech_samples
    if (not isinstance(body, dict)
            or set(body) - {'action', 'session_id', 'enabled', 'source', 'sequence', 'pcm', 'echo_cancelled'}
            or body.get('action') not in {'status', 'start', 'stop', 'mute', 'speaker', 'audio', 'playback'}
            or (body.get('action') in {'mute', 'speaker', 'playback'} and type(body.get('enabled')) is not bool)
            or type(body.get('echo_cancelled', False)) is not bool
            or body.get('source', 'microphone') not in {'microphone', 'remote'}):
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
                        muted=_muted, speaker=_speaker, source='remote' if _remote else 'microphone',
                        available=_provider is not None and _provider.is_available())
        capture = body.get('session_id')
        if not isinstance(capture, str) or str(uuid.UUID(capture)) != capture:
            raise ValueError('Invalid voice capture identity')
        if body['action'] == 'audio':
            if not active or not _remote or _capture != capture:
                raise ValueError('This call no longer owns the remote microphone')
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
            if rec is not None and rec.is_recording:
                rec._on_audio_block(np, np.frombuffer(data, dtype='<i2').reshape(-1, 1))
            return dict(active=True, sessionId=capture, muted=_muted, speaker=_speaker)
        if body['action'] == 'playback':
            if not active or not _remote or _capture != capture:
                raise ValueError('This call no longer owns remote playback')
            _remote_playing = body['enabled']
            return dict(active=True)
        if body['action'] in {'mute', 'speaker'}:
            if not active or _capture != capture:
                raise ValueError('This call no longer owns the microphone')
            if body['action'] == 'mute':
                _muted = body['enabled']
                _barge_speech_samples = 0  # Pre-mute speech must not count toward an interruption.
                rec = voice._continuous_recorder
                if rec is not None:
                    # Discard the partial utterance; unmute must never submit
                    # words captured before mute. Hermes retains all VAD logic.
                    with rec._lock:
                        rec._frames = []
                        rec._reset_detection_state()
                        rec._start_time = time.monotonic()
                        rec._peak_rms = 0
            else:
                _speaker = body['enabled']
                gateway._set_voice_tts(_speaker and not _remote)
                if not _speaker:
                    voice._tts_playing.set()
            return dict(active=True, sessionId=capture, muted=_muted, speaker=_speaker)
        if body['action'] == 'stop':
            if _capture != capture:
                if _capture is None and not voice.is_continuous_active() and not gateway._voice_mode_enabled():
                    return dict(active=False)
                raise ValueError('Another voice capture owns the microphone')
            gateway._end_voice_chat(stop_loop=True, stop_tts=True)
            voice._tts_playing.set()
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
        from speech.wake_word.listener import is_listening
        if is_listening():
            raise ValueError('Pause wake-word listening before starting continuous voice.')
        save_config({'stt': {'enabled': True, 'provider': PROVIDER, 'streaming': False},
                     'voice': {'beep_enabled': False}}, merge_existing=True)
        _provider.warm()
        stt = _voice_stt()
        _barge_monitor = stt.SileroBargeMonitor()
        if capture in _retired_captures:
            raise ValueError('This voice start was cancelled')
        _install_speaker_guard()
        _install_voice_events()
        with gateway._voice_sid_lock:
            gateway._voice_event_sid = capture
        _capture = capture
        _muted, _speaker = False, True
        _remote = body.get('source') == 'remote'
        # Only a remote client can declare echo cancellation for its own speaker.
        _echo_cancelled = _remote and body.get('echo_cancelled', False)
        _barge_speech_samples = 0
        _remote_playing, _audio_sequence, _last_audio = False, 0, time.monotonic()
        os.environ['HERMES_VOICE'] = '1'
        gateway._set_voice_tts(not _remote)
        voice.set_voice_busy_probe(lambda: _muted or _remote_playing or gateway._any_session_running())
        if _remote:
            from speech.voice.mode import AudioRecorder
            class RemoteRecorder(AudioRecorder):
                def _ensure_stream(self):
                    # Only the input mechanism changes. Native Hermes retains
                    # VAD, utterance limits, STT, stop phrases and rearming.
                    self._sample_rate = 16000
            voice._continuous_recorder = RemoteRecorder()

        def transcript(text):
            if _capture != capture or _muted or not gateway._voice_mode_enabled():
                return
            if _speaker and not _remote:
                voice._tts_playing.clear()  # Hold capture while product prompt delivery starts.
            gateway._vr_transcript({'text': text})

        def ended(**payload):
            gateway._end_voice_chat(stop_loop=False, stop_tts=True)
            voice._tts_playing.set()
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
                voice._tts_playing.set()
            gateway._vr_on_status(value)
            if value == 'idle':
                _release_capture(capture)

        cfg = gateway._voice_cfg_dict()
        number = gateway._voice_cfg_number
        try:
            if voice._continuous_recorder is None:
                voice._continuous_recorder = voice.create_audio_recorder()
            rec = voice._continuous_recorder
            if rec is not None and not getattr(rec, '_avatar_call', False):
                native_start = rec.start
                def rearm(*args, **kwargs):
                    # A silence/transcription callback may finish after hang-up.
                    # Fence native rearming with the same capture owner as Stop.
                    with _lock:
                        if _capture == capture and gateway._voice_mode_enabled():
                            return native_start(*args, **kwargs)
                rec.start = rearm
                native_stop = rec.stop
                def stop_recording():
                    # Hermes already tracks sustained speech and tolerated dips.
                    # A brief noise peak or empty timeout must not reach STT.
                    if not getattr(rec, '_has_spoken', True):
                        rec.cancel()
                        return None
                    return native_stop()
                rec.stop = stop_recording
                native_stream = rec._ensure_stream
                def ensure_stream():
                    # Hermes chooses the device's actual sample rate before
                    # opening CoreAudio. Start its silence budget only after
                    # that potentially slow acquisition has finished.
                    native_stream()
                    rec._start_time = time.monotonic()
                    if _capture == capture and _barge_monitor is not None:
                        try:
                            # Load Silero now, so the first audio block is not delayed.
                            _barge_monitor.prepare(rec._sample_rate)
                        except Exception:
                            logging.getLogger(__name__).warning('Silero barge-in preparation failed', exc_info=True)
                rec._ensure_stream = ensure_stream
                native_block = rec._on_audio_block
                def block(np, audio):
                    if _capture == capture and (_muted or _remote_playing or _remote and gateway._any_session_running()):
                        if _echo_safe_barge_active(capture):
                            # Speech only interrupts; it is never transcribed as
                            # a turn, because the audio below is still silence.
                            try:
                                _echo_safe_barge(capture, gateway, voice, rec._sample_rate, audio.reshape(-1))
                            except Exception:
                                logging.getLogger(__name__).warning('Echo-safe barge-in check failed', exc_info=True)
                        # Feed silence through Hermes, so its native timeouts
                        # and stop behavior still run without retaining speech.
                        audio = np.zeros_like(audio)
                    elif (_capture == capture and _barge_monitor is not None and not _muted
                          and not voice._tts_playing.is_set()):
                        try:
                            flat = audio.reshape(-1)
                            if _barge_monitor.rising_edge(flat, rec._sample_rate):
                                _barge_in(capture, gateway, voice)
                        except Exception:
                            logging.getLogger(__name__).warning('Silero barge-in check failed', exc_info=True)
                    return native_block(np, audio)
                rec._on_audio_block = block
                rec._avatar_call = True
            if capture in _retired_captures:
                raise ValueError('This voice start was cancelled')
            started = voice.start_continuous(
                on_transcript=transcript, on_status=status,
                on_silent_limit=lambda: ended(no_speech_limit=True),
                on_stop_phrase=lambda text: ended(stop_phrase=True, text=text),
                silence_threshold=number(cfg.get('silence_threshold'), 200),
                silence_duration=number(cfg.get('silence_duration'), 0.9),
                max_recording_seconds=number(cfg.get('max_recording_seconds'), 120.0),
                auto_restart=True)
            if not started:
                raise ValueError('Hermes could not acquire the microphone')
            if _remote:
                def expire():
                    # This is the microphone consent lease, not a peer retry
                    # or connection owner. Lost clients cannot leave a call on.
                    while _capture == capture:
                        time.sleep(1)
                        if _capture == capture and time.monotonic() - _last_audio > 15:
                            control(dict(action='stop', session_id=capture))
                            return
                threading.Thread(target=expire, name='hermes-remote-mic-lease', daemon=True).start()
        except Exception:
            gateway._end_voice_chat(stop_loop=True, stop_tts=True)
            voice._tts_playing.set()
            _release_capture(capture)
            raise
        return dict(active=True, sessionId=capture, stt=PROVIDER, muted=False, speaker=True)


def _release_capture(capture):
    global _capture, _barge_monitor, _echo_cancelled, _barge_speech_samples
    if _capture != capture:
        return
    _echo_cancelled, _barge_speech_samples = False, 0
    from hermes_cli import voice
    rec = voice._continuous_recorder
    if rec is not None:
        rec.shutdown()  # cancel() alone keeps Hermes' input stream open.
        voice._continuous_recorder = None
    _capture = None
    if _barge_monitor is not None:
        _barge_monitor.reset()
        _barge_monitor = None
