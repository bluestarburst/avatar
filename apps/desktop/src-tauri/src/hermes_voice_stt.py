"""Parakeet Unified INT8 (English) and Silero VAD for Hermes continuous voice calls.

Models are installed by the desktop host under ``ASSISTANT_SPEECH_MODELS_ROOT``.
Composer push-to-talk keeps Moonshine in ``assistant-local-speech``.
"""
import importlib.util
import logging
import math
import os
import struct
import wave
from pathlib import Path

PARAKEET_MODEL_ID = 'sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming'
SILERO_VAD_ID = 'silero-vad'
_LOGGER = logging.getLogger(__name__)


def models_root():
    root = os.environ.get('ASSISTANT_SPEECH_MODELS_ROOT')
    if not root:
        raise RuntimeError('Voice speech models are unavailable until the desktop host prepares them.')
    return Path(root)


def parakeet_directory():
    return models_root() / PARAKEET_MODEL_ID


def silero_model_path():
    return models_root() / SILERO_VAD_ID / 'silero_vad.onnx'


def models_ready():
    directory = parakeet_directory()
    required = ('encoder.int8.onnx', 'encoder.int8.weights', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt')
    return all((directory / name).is_file() for name in required) and silero_model_path().is_file()


def is_available():
    return importlib.util.find_spec('sherpa_onnx') is not None and models_ready()


class SileroSpeech:
    """Whether each 16 kHz block holds speech. Silero supports only 8 and 16 kHz.

    `lift` raises quiet audio first, so whispers are detected. `silence` is how
    long a block still counts as speech after the last word.
    """

    def __init__(self, lift=False, silence=0.25, threshold=0.4, min_speech_duration=0.04):
        import sherpa_onnx
        config = sherpa_onnx.VadModelConfig()
        config.sample_rate = 16000
        config.num_threads = 1
        config.silero_vad.model = str(silero_model_path())
        config.silero_vad.threshold = threshold
        config.silero_vad.min_speech_duration = min_speech_duration
        config.silero_vad.min_silence_duration = silence
        self._lift, self._peak = lift, 0.0
        self._detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)

    def __call__(self, pcm16):
        samples = pcm16.astype('float32') / 32768.0
        if self._lift:
            self._peak = max(float(abs(samples).max(initial=0.0)), self._peak * 0.97)
            if self._peak > 0.006:      # Below this there is only microphone hiss.
                samples *= max(1.0, min(12.0, 0.35 / self._peak))
        self._detector.accept_waveform(samples.tolist())
        while not self._detector.empty():
            self._detector.pop()  # Only the live state matters; do not fill its segment buffer.
        return bool(self._detector.is_speech_detected())


class SpeechGate:
    """Silero plus a slow noise floor, so steady background sound does not become a turn.

    Silero detects speech in television, babble and fans as well as a caller. This
    gate learns the loudness of the room from the first blocks of a turn, then
    requires a caller's speech to rise clearly above it. Once a caller is
    confirmed, the floor is frozen so a long sentence is not cut off by its own
    louder syllables. A short run of quiet blocks releases the confirmation.

    Tuned for 100 ms blocks. The default thresholds accept quiet speech and short
    "yes" while rejecting steady TV, babble and fan noise.
    """

    def __init__(self, speech=None, *, silence=0.25, window=20, percentile=0.6,
                 start_ratio=1.6, hold_ratio=1.2, hysteresis=3, min_floor=12.0,
                 init_blocks=5, confirm=3, silence_reset=8, down=0.02):
        self._speech = speech if speech is not None else SileroSpeech(lift=False, silence=silence)
        self.window = window
        self.percentile = percentile
        self.start_ratio = start_ratio
        self.hold_ratio = hold_ratio
        self.hysteresis = hysteresis
        self.min_floor = min_floor
        self.init_blocks = init_blocks
        self.confirm = confirm
        self.silence_reset = silence_reset
        self.down = down
        self.reset()

    def reset(self):
        import collections
        self._hist = collections.deque(maxlen=self.window)
        self._quiet_levels = collections.deque(maxlen=self.silence_reset)
        self._floor = self.min_floor
        self._frozen = 0.0
        self._blocks = 0
        self._run = 0
        self._quiet = 0
        self._active = False
        self._hold = 0
        self._confirmed = False

    def __call__(self, pcm16):
        import numpy as np
        samples = np.asarray(pcm16)
        if samples.ndim > 1:
            samples = samples.reshape(-1)
        level = float(np.sqrt(np.mean(samples.astype('f4') ** 2))) if samples.size else 0.0
        speech = bool(self._speech(samples))
        return self._step(level, speech)

    def _step(self, level, speech):
        use_floor = self._frozen if self._confirmed else self._floor
        if not speech:
            ok = False
        elif self._active:
            ok = level >= use_floor * self.hold_ratio
        else:
            ok = level >= use_floor * self.start_ratio
        if ok:
            self._active = True
            self._hold = self.hysteresis
            voiced = True
            self._run += 1
            self._quiet = 0
            self._quiet_levels.clear()
            if not self._confirmed and self._run >= self.confirm:
                self._confirmed = True
                self._frozen = use_floor
        elif self._active and self._hold > 0 and speech:
            self._hold -= 1
            voiced = True
            self._quiet = 0
            self._quiet_levels.clear()
            self._run = 0
        else:
            self._active = False
            self._hold = 0
            voiced = False
            self._run = 0
            self._quiet += 1
            self._quiet_levels.append(level)
            if self._confirmed and self._quiet >= self.silence_reset:
                self._confirmed = False
                self._hist.clear()
                baseline = max(self._quiet_levels, default=self.min_floor)
                self._floor = max(self.min_floor, baseline)
        self._hist.append(level)
        if not self._confirmed:
            if self._blocks < self.init_blocks:
                self._floor = max(self.min_floor, min(self._hist))
            else:
                values = sorted(self._hist)
                index = max(0, min(len(values) - 1, math.ceil(len(values) * self.percentile) - 1))
                raw = max(self.min_floor, values[index])
                if raw >= self._floor:
                    self._floor = raw
                else:
                    self._floor += (raw - self._floor) * self.down
        self._blocks += 1
        return voiced


class LiveUtterance:
    """Rolling transcription of one utterance while it is still being spoken.

    Parakeet is an offline model, so this re-reads the utterance: every 0.8 s of
    new speech for a partial, and once at each short pause. The pause reading is
    normally the final one, so the text is ready before Hermes ends the turn.
    Long speech is closed at pauses to bound each reading. Counted in samples.
    """
    RATE = 16000
    FRAME = 320                     # 20 ms
    PARTIAL = int(0.8 * RATE)
    PAUSE = int(0.2 * RATE)
    SPOKEN = int(0.15 * RATE)       # More than one block; Silero already ignores clicks.
    LEAD = int(0.5 * RATE)
    CLOSE_AFTER = 12 * RATE
    CLOSE_PAUSE = int(0.6 * RATE)

    def __init__(self, transcribe, voiced, on_speech=None, on_pause=None):
        self._is_voiced = voiced    # Whether the audio being pushed holds speech.
        self._transcribe, self._on_speech, self._on_pause = transcribe, on_speech, on_pause
        self._audio = bytearray()
        self._closed = []           # Finished parts of a long utterance.
        self._text = ''
        self._scanned = self._voiced = self._first = self._read = self._paused = 0
        self._spoke = 0             # Voiced samples.
        self._heard = False

    @property
    def text(self):
        return ' '.join(part for part in [*self._closed, self._text] if part)

    def push(self, chunk):
        self._audio.extend(chunk)
        voiced = self._is_voiced()
        end = len(self._audio) // 2
        while end - self._scanned >= self.FRAME:
            self._scanned += self.FRAME
            if voiced:
                self._first = self._first or max(1, self._scanned - self.FRAME)
                self._voiced = self._scanned
                self._spoke += self.FRAME
        if self._spoke < self.SPOKEN:
            return
        if not self._heard:
            self._heard = True
            if self._on_speech:
                self._on_speech()
        quiet = self._scanned - self._voiced
        if quiet >= self.PAUSE and self._paused < self._voiced:
            self._paused = self._voiced
            self._decode()
            if self._on_pause and self.text:
                self._on_pause(self.text)
        elif quiet < self.PAUSE and self._scanned - max(self._read, self._first) >= self.PARTIAL:
            self._decode()
        if self._voiced - self._first >= self.CLOSE_AFTER and quiet < self.PAUSE:
            # Speech with no pause must still give bounded readings and bounded
            # decoder input; keep the closed part in the transcript.
            self._close_part()
        if quiet >= self.CLOSE_PAUSE and self._voiced - self._first > self.CLOSE_AFTER and self._read >= self._voiced:
            self._close_part()

    def _close_part(self):
        if self._voiced > self._read:
            self._decode()
        if self._text:
            self._closed.append(self._text)
        self._audio.clear()
        self._text = ''
        self._scanned = self._voiced = self._first = self._read = self._paused = 0

    def finish(self):
        """The whole utterance. Instant when nothing was said after the last pause."""
        if self._first and self._voiced > self._read:
            self._decode()
        return self.text

    def _decode(self):
        import numpy as np
        start = max(0, self._first - self.LEAD)
        audio = np.frombuffer(bytes(self._audio[start * 2:len(self._audio) // 2 * 2]), '<i2').astype('f4') / 32768.0
        self._text = self._transcribe(audio)
        self._read = self._scanned


class ParakeetEngine:
    def __init__(self):
        self.recognizer = None
        self.lock = __import__('threading').RLock()

    def warm(self):
        with self.lock:
            if self.recognizer is not None:
                return
            if not is_available():
                raise RuntimeError('Parakeet or Silero VAD is not installed on this host.')
            import sherpa_onnx
            directory = parakeet_directory()
            self.recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
                encoder=str(directory / 'encoder.int8.onnx'),
                decoder=str(directory / 'decoder.int8.onnx'),
                joiner=str(directory / 'joiner.int8.onnx'),
                tokens=str(directory / 'tokens.txt'),
                model_type='nemo_transducer',
                num_threads=4,
            )
            silence = [0.0] * 1600
            stream = self.recognizer.create_stream()
            stream.accept_waveform(16000, silence)
            self.recognizer.decode_stream(stream)

    def transcribe_file(self, file_path, *, language=None):
        self.warm()
        pcm, sample_rate = read_pcm16_mono(file_path)
        # Pass the original rate to Sherpa's resampler. Discarding samples
        # aliases high frequencies into the speech band.
        if not 8000 <= sample_rate <= 96000 or not pcm:
            raise RuntimeError('Microphone sample rate is unsupported or audio is empty')
        import numpy as np
        return self.transcribe_samples(np.asarray(pcm, dtype=np.float32) / 32768.0, sample_rate)

    def transcribe_samples(self, audio, sample_rate=16000):
        """Text for mono float samples (-1..1) at their own rate."""
        self.warm()
        import numpy as np
        audio = np.array(audio, dtype=np.float32)
        # Remove microphone DC bias before estimating gain. A sustained
        # offset can otherwise hide quiet speech from the peak check.
        audio -= audio.mean()
        np.clip(audio, -1.0, 1.0, out=audio)
        normalize_quiet_speech(audio)
        # Parakeet returns nothing for a word shorter than a second without silence around it.
        audio = np.pad(audio, int(sample_rate * 0.3))
        with self.lock:
            stream = self.recognizer.create_stream()
            stream.accept_waveform(sample_rate, audio)
            self.recognizer.decode_stream(stream)
            return stream.result.text.strip()


def read_pcm16_mono(file_path):
    with wave.open(str(file_path), 'rb') as audio:
        channels = audio.getnchannels()
        width = audio.getsampwidth()
        rate = audio.getframerate()
        frames = audio.getnframes()
        payload = audio.readframes(frames)
    if width != 2:
        raise RuntimeError('Expected 16-bit PCM audio')
    count = len(payload) // 2
    samples = struct.unpack(f'<{count}h', payload)
    if channels == 1:
        return samples, rate
    if channels != 2:
        raise RuntimeError('Unsupported channel count')
    mono = []
    for index in range(0, len(samples), 2):
        left, right = samples[index], samples[index + 1]
        mono.append(int((left + right) / 2))
    return tuple(mono), rate


def normalize_quiet_speech(samples):
    import numpy as np
    peak = np.abs(samples).max(initial=0.0)
    if 1e-6 < peak < 0.35:
        samples *= min(12.0, 0.35 / peak)
