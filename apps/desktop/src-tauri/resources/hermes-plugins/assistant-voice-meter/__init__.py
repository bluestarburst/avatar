"""The microphone level while Hermes records, as ``plugin.assistant-voice-meter.level``.

Hermes has no plugin hook that sees live audio: ``pre_transcription`` receives
only the finished utterance file. So this watches the running recorder. The one
private edge is the recorder instance held by ``hermes_cli.voice``; what is read
from it, ``is_recording`` and ``current_rms``, is public, and nothing is patched
or written.

The level goes out with the public ``broadcast_plugin_event``. A voice capture is
not a Hermes session, and ``hermes serve`` serves no plugin session stream, so
``emit_to_session`` and ``register_rpc`` have nobody to reach.
"""
import logging
import math
import sys
import threading
import time

logger = logging.getLogger(__name__)

PLUGIN_ID = "assistant-voice-meter"
FULL_SCALE = 8000  # The RMS Hermes' own terminal meter shows as full.
ACTIVE_SECONDS = 0.1
IDLE_SECONDS = 0.5


def recording_level():
    """0..1 while Hermes is recording, otherwise None."""
    if "hermes_cli.voice" not in sys.modules:
        return None  # Voice never started here; do not load audio support to find out.
    from hermes_cli import voice

    recorder = getattr(voice, "_continuous_recorder", None)
    if recorder is None or not recorder.is_recording:
        return None
    return round(math.sqrt(min(max(recorder.current_rms, 0), FULL_SCALE) / FULL_SCALE), 2)


class Meter:
    """Emits each change in level, and one closing zero when recording ends."""

    def __init__(self, emit):
        self.emit = emit
        self.shown = 0.0

    def tick(self):
        """Sample once and return how long to wait before the next sample."""
        level = recording_level()
        value = level or 0.0
        if value != self.shown:
            self.emit(value)
            self.shown = value
        return IDLE_SECONDS if level is None else ACTIVE_SECONDS


def _broadcast(level):
    from hermes_cli.plugin_events import broadcast_plugin_event

    broadcast_plugin_event(PLUGIN_ID, "level", {"level": level})


def _watch():
    meter = Meter(_broadcast)
    while True:
        try:
            delay = meter.tick()
        except Exception:
            logger.debug("voice level sample failed", exc_info=True)
            delay = IDLE_SECONDS
        time.sleep(delay)


def register(ctx):
    if not any(thread.name == PLUGIN_ID for thread in threading.enumerate()):
        threading.Thread(target=_watch, name=PLUGIN_ID, daemon=True).start()
