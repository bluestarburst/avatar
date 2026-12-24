"""Parakeet Ultra INT8 and Silero VAD for Hermes continuous voice calls.

Models are installed by the desktop host under ``ASSISTANT_SPEECH_MODELS_ROOT``.
Composer push-to-talk keeps Moonshine in ``assistant-local-speech``.
"""
import importlib.util
import logging
import os
import struct
import wave
from pathlib import Path

PARAKEET_MODEL_ID = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8'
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
    required = ('encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt')
    return all((directory / name).is_file() for name in required) and silero_model_path().is_file()


def is_available():
    return importlib.util.find_spec('sherpa_onnx') is not None and models_ready()


class SileroSpeech:
    """Whether each 16 kHz block holds speech. Silero supports only 8 and 16 kHz."""

    def __init__(self):
        import sherpa_onnx
        config = sherpa_onnx.VadModelConfig()
        config.sample_rate = 16000
        config.num_threads = 1
        config.silero_vad.model = str(silero_model_path())
        config.silero_vad.threshold = 0.5
        config.silero_vad.min_speech_duration = 0.08
        config.silero_vad.min_silence_duration = 0.25
        self._detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)

    def __call__(self, pcm16):
        self._detector.accept_waveform((pcm16.astype('float32') / 32768.0).tolist())
        while not self._detector.empty():
            self._detector.pop()  # Only the live state matters; do not fill its segment buffer.
        return bool(self._detector.is_speech_detected())


class LiveUtterance:
    """Rolling transcription of one utterance while it is still being spoken.

    Parakeet is an offline model, so this re-reads the utterance: every 0.8 s of
    new speech for a partial, and once at each short pause. The pause reading is
    normally the final one, so the text is ready before Hermes ends the turn.
    Long speech is closed at pauses to bound each reading. Counted in samples.
    """
    RATE = 16000
    FRAME = 320                     # 20 ms
    LEVEL = 200                     # Hermes' own speech level (RMS).
    PARTIAL = int(0.8 * RATE)
    PAUSE = int(0.2 * RATE)
    LEAD = int(0.5 * RATE)
    CLOSE_AFTER = 12 * RATE
    CLOSE_PAUSE = int(0.6 * RATE)

    def __init__(self, transcribe, on_speech=None, on_pause=None):
        self._transcribe, self._on_speech, self._on_pause = transcribe, on_speech, on_pause
        self._audio = bytearray()
        self._closed = []           # Finished parts of a long utterance.
        self._text = ''
        self._scanned = self._voiced = self._first = self._read = self._paused = 0
        self._loud = 0              # Voiced samples, to ignore clicks.
        self._loudest_after = 0     # Loudest frame since the last reading.
        self._heard = False

    @property
    def text(self):
        return ' '.join(part for part in [*self._closed, self._text] if part)

    def push(self, chunk):
        import numpy as np
        self._audio.extend(chunk)
        end = len(self._audio) // 2
        while end - self._scanned >= self.FRAME:
            frame = np.frombuffer(bytes(self._audio[self._scanned * 2:(self._scanned + self.FRAME) * 2]), '<i2').astype('f4')
            level = float(np.sqrt((frame * frame).mean()))
            self._scanned += self.FRAME
            self._loudest_after = max(self._loudest_after, level)
            if level > self.LEVEL:
                self._first = self._first or max(1, self._scanned - self.FRAME)
                self._voiced = self._scanned
                self._loud += self.FRAME
        if self._loud < self.PAUSE:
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
        if quiet >= self.CLOSE_PAUSE and self._voiced - self._first > self.CLOSE_AFTER and self._read >= self._voiced:
            self._closed.append(self._text)
            del self._audio[:self._scanned * 2]
            self._text = ''
            self._scanned = self._voiced = self._first = self._read = self._paused = self._loudest_after = 0

    def finish(self):
        """The whole utterance. Instant when nothing was said after the last pause."""
        unread = self._voiced > self._read or self._loudest_after > self.LEVEL / 2
        if self._first and unread:
            self._decode()
        return self.text

    def _decode(self):
        import numpy as np
        start = max(0, self._first - self.LEAD)
        audio = np.frombuffer(bytes(self._audio[start * 2:len(self._audio) // 2 * 2]), '<i2').astype('f4') / 32768.0
        self._text = self._transcribe(audio)
        self._read, self._loudest_after = self._scanned, 0


class ParakeetEngine:
    def __init__(self):
        self.recognizer = None
        self.lock = __import__('threading').RLock()

    def warm(self):
        with self.lock:
            if self.recognizer is not None:
                return
            if not is_available():
                raise RuntimeError('Parakeet Ultra or Silero VAD is not installed on this host.')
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
