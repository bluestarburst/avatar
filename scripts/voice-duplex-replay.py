#!/usr/bin/env python3
"""Replay spoken conversations through Avatar's call path and gate the result.

Runs the shipped floor control, live transcription, Silero and Parakeet with
Hermes' own recorder. Time is counted in audio samples, so a run gives the same
decisions on any machine; only the reported model milliseconds vary. No
microphone, speaker, network or language model is used.

    python scripts/voice-duplex-replay.py --hermes-source <release> --models <speech-models>

Run it with the Hermes environment's Python (NumPy and sherpa-onnx). Spoken
fixtures are made once with the system voice and kept in --fixtures. Exit code 1
means a gate failed.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import time as wall
import types
import wave

REPO = Path(__file__).resolve().parents[1]
RATE, BLOCK = 16000, 1600
LINK = 0.1  # One-way delay from the host's answer to the caller's speaker.
SAY = {
    'turn': 'What is the weather like in Boston tomorrow morning?',
    'first': 'I would like to book a table',
    'second': 'for four people on Friday.',
    'interrupt': 'Actually wait, can you tell me about the second one instead?',
    'short': 'Hold on.',
    'yes': 'Yes.',
    'hello': 'Hello.',
    'thanks': 'Thank you.',
    'back': 'Mm hmm.',
    'ok': 'Okay.',
    'reply': 'The first option is a small hotel near the harbor. It has a garden, a library, and breakfast is included every day.',
}
REPLY, QUESTION = SAY['reply'], 'Would you like me to book it for you?'


def make_fixtures(folder):
    folder.mkdir(parents=True, exist_ok=True)
    for index, (name, text) in enumerate(SAY.items()):
        path = folder / f'{name}.wav'
        if path.is_file():
            continue
        if platform.system() == 'Windows':
            other = name == 'reply'  # A different voice for the assistant.
            script = ('Add-Type -AssemblyName System.Speech;$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;'
                      '$v=$s.GetInstalledVoices()|%{$_.VoiceInfo.Name};'
                      f'$s.SelectVoice($v[{"-1" if other else "0"}]);'
                      '$f=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono);'
                      '$s.SetOutputToWaveFile($env:REPLAY_WAV,$f);$s.Speak($env:REPLAY_TEXT);$s.Dispose()')
            subprocess.run(['powershell', '-NoProfile', '-Command', script], check=True,
                           env={**os.environ, 'REPLAY_WAV': str(path), 'REPLAY_TEXT': text})
        elif platform.system() == 'Darwin':
            subprocess.run(['say', '-v', 'Daniel' if name == 'reply' else 'Samantha', '-o', str(path),
                            '--data-format=LEI16@16000', text], check=True)
        else:
            raise SystemExit(f'Provide {name}.wav (16 kHz mono, "{text}") in {folder}')


def words(text):
    text = re.sub(r"[^\w\s]", '', text.lower())
    return ' '.join({'4': 'four', '2nd': 'second', 'okay': 'ok'}.get(word, word) for word in text.split()).split()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--models', type=Path, required=True, help='speech-models folder in the app data')
    parser.add_argument('--fixtures', type=Path, default=Path(tempfile.gettempdir()) / 'avatar-duplex-fixtures')
    parser.add_argument('--json', type=Path, help='also write every scenario here')
    args = parser.parse_args()
    make_fixtures(args.fixtures)
    sys.dont_write_bytecode = True
    scratch = tempfile.TemporaryDirectory(prefix='avatar-duplex-')
    os.environ['HERMES_HOME'] = scratch.name
    os.environ['ASSISTANT_SPEECH_MODELS_ROOT'] = str(args.models)
    sys.path.insert(0, str(args.hermes_source))
    import numpy as np
    from speech.voice import mode
    spec = importlib.util.spec_from_file_location('avatar_voice', REPO / 'apps/desktop/src-tauri/src/hermes_voice.py')
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)
    stt, duplex = host._voice_stt(), host._sibling('hermes_voice_duplex')
    engine = stt.ParakeetEngine()
    engine.warm()

    clock = types.SimpleNamespace(samples=0)
    now = lambda: 1000.0 + clock.samples / RATE
    fake = types.SimpleNamespace(monotonic=now, strftime=wall.strftime, time=wall.time, sleep=lambda _s: None)
    mode.time = host.time = fake
    decode_ms = []

    def read(samples):
        began = wall.perf_counter()
        text = engine.transcribe_samples(samples)
        decode_ms.append((wall.perf_counter() - began) * 1000)
        return text

    def load(name):
        with wave.open(str(args.fixtures / f'{name}.wav')) as audio:
            samples = np.frombuffer(audio.readframes(audio.getnframes()), '<i2').astype(np.float32)
        voiced = np.flatnonzero(np.abs(samples) > 300)
        return samples[voiced[0]:voiced[-1] + 1]  # Exact speech bounds are the ground truth.
    clips = {name: load(name) for name in SAY}
    length = lambda name: len(clips[name]) / RATE

    def scene(parts, seconds, noise=25):
        audio = np.random.default_rng(7).normal(0, noise, int(seconds * RATE)).astype(np.float32)
        for at, name, gain in parts:
            start = int(at * RATE)
            audio[start:start + len(clips[name])] += clips[name] * gain
        return np.clip(audio, -32768, 32767).astype(np.int16)

    def replay(audio, playing=None, spoken=REPLY, silence=0.9):
        clock.samples = 0
        turns, stops, floors, finish_ms = [], [], [], []
        rec = host._call_audio(mode.AudioRecorder)()
        rec._silence_duration, rec._silence_threshold = silence, 200

        def arm():
            rec._frames, rec._recording, rec._peak_rms = [], True, 0
            rec._reset_detection_state()
            rec._start_time, rec._on_silence_stop = now(), lambda: None
            live = stt.LiveUtterance(read, lambda: rec.voiced)
            rec._live = types.SimpleNamespace(push_audio=live.push, utterance=live)

        def ended():
            if rec._has_spoken:
                began = wall.perf_counter()
                text = rec._live.utterance.finish()
                finish_ms.append((wall.perf_counter() - began) * 1000)
                turns.append((round(clock.samples / RATE, 2), text))
            arm()
        rec._fire_silence_callback = ended
        arm()
        host._floor = duplex.Floor(np, stt.SileroSpeech(), lambda samples: read(samples.astype('float32') / 32768.0),
                                   lambda: [spoken], lambda work, done: done(work()))
        host._muted, host._capture = False, 'replay'
        host._waiting.clear()
        host._barge_in = lambda *_args: stops.append(round(clock.samples / RATE, 2))
        told = False
        for start in range(0, len(audio) - BLOCK + 1, BLOCK):
            clock.samples = start + BLOCK
            at = clock.samples / RATE
            should = bool(playing and playing[0] <= at < playing[1] and not (stops and at >= stops[0] + 2 * LINK))
            if should != told:
                before = host._floor.floor
                host._floor.set_playing(should)
                told = should
                if host._floor.floor == 'stop' and before != 'stop':
                    host._barge_in()
            host._hear('replay', None, rec, audio[start:start + BLOCK])
            floors.append((round(at, 2), host._floor.floor))
        first = lambda *states: next((at for at, floor in floors if floor in states), None)
        return dict(turns=turns, stops=stops, lowered=first('duck', 'pause', 'stop'), paused=first('pause', 'stop'),
                    held=round(sum(floor in ('pause', 'stop') for _at, floor in floors) * BLOCK / RATE, 1),
                    end=floors[-1][1], finish_ms=finish_ms)

    failures, results = [], {}

    def gate(name, result, *checks):
        results[name] = {key: value for key, value in result.items() if key != 'finish_ms'}
        broken = [label for label, ok in checks if not ok]
        failures.extend(f'{name}: {label}' for label in broken)
        said = ' | '.join(text for _at, text in result['turns']) or '-'
        print(f"{'FAIL' if broken else 'ok  '} {name:<34} stop={result['stops'] or '-'} heard: {said}"
              + (f"   <- {', '.join(broken)}" if broken else ''))
        finishes.extend(result['finish_ms'])
    finishes, waits, reactions, stop_times = [], [], [], []

    def said(result, *names):
        """All the words, once, in order, across however many turns were expected."""
        return words(' '.join(text for _at, text in result['turns'])) == words(' '.join(SAY[name] for name in names))

    for offset in (0, .02, .04, .06, .08):
        at = 1 + offset
        result = replay(scene([(at, 'turn', 1)], at + length('turn') + 2.5))
        waits += [result['turns'][0][0] - at - length('turn')] if result['turns'] else []
        gate(f'question +{offset:.2f}s', result, ('one turn', len(result['turns']) == 1), ('every word', said(result, 'turn')),
             ('answered within 1.2 s', bool(waits) and waits[-1] <= 1.2))
        at = 3 + offset
        result = replay(scene([(at, 'interrupt', 1)], at + length('interrupt') + 2.5), (0.5, 60))
        if result['stops']:
            reactions.append(result['paused'] - at)
            stop_times.append(result['stops'][0] - at)
        gate(f'interruption +{offset:.2f}s', result, ('stops once', len(result['stops']) == 1), ('every word', said(result, 'interrupt')),
             ('quiet within 0.8 s', bool(reactions) and reactions[-1] <= 0.8),
             ('stopped within 1.3 s', bool(stop_times) and stop_times[-1] <= 1.3))
    for name in ('yes', 'hello', 'thanks'):
        for label, gain, noise in (('', 1, 25), (', quiet', 0.05, 8), (', noisy room', 1, 500)):
            result = replay(scene([(1, name, gain)], 4, noise))
            gate(f'one word: {name}{label}', result, ('one turn', len(result['turns']) == 1), ('the word', said(result, name)))
    result = replay(scene([(14.9, 'yes', 1)], 18))
    gate('one word as the wait runs out', result, ('one turn', len(result['turns']) == 1), ('the word', said(result, 'yes')))
    result = replay(scene([(1, 'turn', 1), (6 + length('turn'), 'reply', 0.1)], 7 + length('turn') + length('reply')), (5 + length('turn'), 60))
    gate('a voice across the room', result, ('never stops', not result['stops']), ('never lowers', result['lowered'] is None))
    result = replay(scene([(3, 'short', 1)], 6), (0.5, 60))
    gate('short interruption', result, ('stops once', len(result['stops']) == 1), ('every word', said(result, 'short')))
    for name in ('back', 'ok'):
        result = replay(scene([(3, name, 1)], 7), (0.5, 60))
        gate(f'listening sound: {name}', result, ('never stops', not result['stops']), ('not a turn', not result['turns']),
             ('reply resumes', result['end'] == 'play'), ('held under 1 s', result['held'] <= 1.0))
    result = replay(scene([(3, 'ok', 1)], 7), (0.5, 60), spoken=QUESTION)
    gate('"okay" answers a question', result, ('stops once', len(result['stops']) == 1), ('every word', said(result, 'ok')))
    result = replay(scene([(3, 'ok', 1), (4.5, 'interrupt', 1)], 5 + length('interrupt') + 2.5), (0.5, 60))
    gate('listening sound, then interruption', result, ('stops once', len(result['stops']) == 1), ('every word', said(result, 'interrupt')))
    for pause in (0.3, 0.5, 0.7):
        end = 1 + length('first')
        result = replay(scene([(1, 'first', 1), (end + pause, 'second', 1)], end + pause + length('second') + 2.5))
        gate(f'thinking pause {pause:.1f}s', result, ('one turn', len(result['turns']) == 1), ('every word', said(result, 'first', 'second')))
    for level in (-6, -12, -20, -30, -40):
        until = 0.5 + length('reply')
        result = replay(scene([(0.5, 'reply', 10 ** (level / 20))], until + 2.5), (0.5, until))
        gate(f'own echo {level} dB', result, ('never stops', not result['stops']), ('not a turn', not result['turns']),
             ('held under 2 s', result['held'] <= 2.0))
    result = replay(scene([(0.5, 'reply', 0.03), (3, 'interrupt', 1)], 3.5 + length('interrupt') + 2.5), (0.5, 60))
    gate('interruption over echo', result, ('stops once', len(result['stops']) == 1), ('every word', said(result, 'interrupt')))
    result = replay(scene([(1, 'interrupt', 1)], 1 + length('interrupt') + 2.5), (1.8, 60))
    gate('reply starts mid-sentence', result, ('stops once', len(result['stops']) == 1), ('every word', said(result, 'interrupt')))
    result = replay(scene([(3, 'interrupt', 1)], 3 + length('interrupt') + 2.5), (0.5, 3.3))
    gate('reply ends as they begin', result, ('one turn', len(result['turns']) == 1), ('every word', said(result, 'interrupt')))
    result = replay(scene([], 12), (0.5, 60))
    gate('quiet room', result, ('never lowers', result['lowered'] is None), ('not a turn', not result['turns']))

    middle = lambda values: sorted(values)[len(values) // 2] if values else float('nan')
    print(f"\nend of question to turn sent  {middle(waits):.2f} s   (0.9 s of it is Hermes' silence rule)")
    print(f'interruption to reply paused  {middle(reactions):.2f} s')
    print(f'interruption to reply stopped {middle(stop_times):.2f} s')
    print(f'reading after the turn ended  {middle(finishes):.0f} ms median, {max(finishes):.0f} ms worst')
    print(f'one Parakeet reading          {middle(decode_ms):.0f} ms median, {max(decode_ms):.0f} ms worst')
    trace = json.dumps(results, sort_keys=True)
    print('trace', hashlib.sha256(trace.encode()).hexdigest()[:16], '(identical audio and code give an identical trace)')
    if args.json:
        args.json.write_text(json.dumps(results, indent=1), encoding='utf-8')
    if failures:
        print(f'\n{len(failures)} gate(s) failed:', *failures, sep='\n  ')
    return bool(failures)


if __name__ == '__main__':
    raise SystemExit(main())
