# Voice-call noise suppression

Voice calls use the bundled Parakeet Unified English INT8 model for continuous
speech-to-text and Silero VAD for speech activity. Silero alone can classify
television, babble, and fan noise as speech, so `hermes_voice_stt.py` adds a
two-tier approach. Tier 1 is implemented; Tier 2 is a planned, documented pass.

## Tier 1 — adaptive noise floor (`SpeechGate`)

`SpeechGate` in `apps/desktop/src-tauri/src/hermes_voice_stt.py` wraps Silero
and gates its speech decision with a slow room-noise floor:

- Audio is evaluated in roughly 100 ms blocks. The floor starts from the quietest
  blocks of a turn and tracks a low percentile of the recent loudness history.
- A caller must exceed the floor by `start_ratio` (1.6) to start speech and
  `hold_ratio` (1.2) to continue it. Three confirmation blocks freeze the floor
  for the sentence, preventing a louder syllable from cutting off the caller.
- Three hysteresis blocks hold speech through brief dips. Eight unvoiced blocks
  release confirmation and relearn the floor from the quiet blocks, so a
  post-speech television spike does not immediately re-trigger a turn.
- `SileroSpeech` uses a 0.4 threshold and 0.04 s minimum speech duration to catch
  interruptions and short answers sooner.
- `LiveUtterance` closes a long continuous utterance into parts at 12 seconds of
  voiced audio when a pause is available, preserving the joined transcript while
  bounding each Parakeet decode.

The gate is used by `CallAudio` in `hermes_voice.py`, the duplex `Floor` in
`hermes_voice_duplex.py` and `scripts/voice-duplex-replay.py`, and the synthetic
gate tests in `apps/desktop/tests/hermes-voice-synthetic.test.py`.

Tier 1 reduces false turns from steady background noise without requiring a
speaker model or an enrollment step. It does not separate two people talking at
once; a loud background voice that rises above the floor can still pass.

## Tier 2 — speaker-locked suppression (VoxLock, future pass)

Tier 2 is documented only; it is not implemented in this change. The intended
approach is [VoxLock](https://github.com/arbazsiddiqui/voxlock) (Apache-2.0), a
27M-parameter speaker-locked suppression model distributed as roughly 74 MB INT8
ONNX weights for CPU inference. Its `v2` model pair is `enroll.onnx` and
`chunk_int8.onnx`; it is designed for Pipecat, LiveKit, and sherpa-onnx 2.0.1+.
`crates/local-speech/Cargo.toml` already pins `sherpa-onnx = "2.0.4"`.

Planned integration:

1. **Enrollment.** During the first caller speech after a call starts, enroll the
   caller's voice from a short clean sample (about 3 seconds). Keep enrollment
   per call and discard it on hang-up. Do not enroll from assistant playback.
2. **Suppression before ASR.** Run `chunk_int8.onnx` on captured caller audio
   before Silero/Parakeet, feeding the gate and recognizer the suppressed signal.
   Keep the raw signal for level metering and duplex echo handling.
3. **Fallback.** Until enrollment completes, or when the model cannot load, use
   Tier 1 `SpeechGate` unchanged. A failed enrollment must not block a call.
4. **Packaging and privacy.** Ship the ONNX files through the existing
   `{app_data}/speech-models/` host-managed model path, verify their checksums,
   and run entirely on-device. Do not send enrollment audio off the machine.
5. **Verification.** Extend the synthetic and duplex replay suites with a
   second-voice fixture that Tier 1 currently passes, assert that VoxLock
   suppresses it while preserving the enrolled caller, and re-run the replay
   timing gates (end-of-question, interruption pause, stop latency, and Parakeet
   decode time) to confirm suppression does not regress responsiveness.

A scratch evaluation of the VoxLock model suppressed a distinct background voice
by roughly 25 dB while preserving the enrolled caller, and suppressed pure
background audio after enrollment. Those measurements are preliminary and need
to be repeated against the repository's fixtures before Tier 2 is enabled.
