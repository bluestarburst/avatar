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


class SileroBargeMonitor:
    """Detects a speech rising edge for Pocket / Hermes TTS barge-in."""

    def __init__(self):
        self._detector = None
        self._speaking = False
        self._rate = None

    def reset(self):
        self._detector = None
        self._speaking = False
        self._rate = None

    @property
    def speaking(self):
        return self._speaking

    def prepare(self, sample_rate):
        """Load the Silero detector for a rate before the first audio block arrives."""
        if self._detector is not None and self._rate == sample_rate:
            return
        import sherpa_onnx
        config = sherpa_onnx.VadModelConfig()
        config.sample_rate = int(sample_rate)
        config.num_threads = 1
        config.silero_vad.model = str(silero_model_path())
        config.silero_vad.threshold = 0.5
        config.silero_vad.min_speech_duration = 0.08
        config.silero_vad.min_silence_duration = 0.25
        self._detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)
        self._rate = sample_rate
        self._speaking = False

    def speech_active(self, pcm16, sample_rate):
        """Feed one block and return whether Silero currently hears speech."""
        if pcm16 is None or len(pcm16) == 0:
            return self._speaking
        self.prepare(sample_rate)
        floats = (pcm16.astype('float32') / 32768.0).tolist()
        self._detector.accept_waveform(floats)
        speaking = self._detector.is_speech_detected() if hasattr(self._detector, 'is_speech_detected') else self._detector.detected()
        self._speaking = bool(speaking)
        return self._speaking

    def rising_edge(self, pcm16, sample_rate):
        previously = self._speaking
        return self.speech_active(pcm16, sample_rate) and not previously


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
        audio = np.asarray(pcm, dtype=np.float32) / 32768.0
        # Remove microphone DC bias before estimating gain. A sustained
        # offset can otherwise hide quiet speech from the peak check.
        audio -= audio.mean()
        np.clip(audio, -1.0, 1.0, out=audio)
        normalize_quiet_speech(audio)
        with self.lock:
            stream = self.recognizer.create_stream()
            stream.accept_waveform(sample_rate, audio)
            self.recognizer.decode_stream(stream)
            text = stream.result.text.strip()
        return text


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
