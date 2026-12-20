#!/usr/bin/env python3
"""Measure Hermes' fixed-silence end-of-turn rule on real speech with inserted pauses.

Hermes 1.0.0 ends a continuous-voice turn in ``AudioRecorder._on_audio_block``
(``speech/voice/mode.py``). Each block takes ``int(rms)``, then ``_track_speech``,
then ``_should_auto_stop``. ``EndpointRule`` is that pair of methods. Times are
integer microseconds. Comparisons use ``>=``, as Hermes does. ``--hermes-tree``
loads the real class from a managed tree (read-only; bytecode writing disabled)
and checks that the port stops on the same block.

The silence timer starts at the end of the first sub-threshold block and does
not stop on that block. A later sub-threshold block stops when its end time is
at least ``silence_duration`` after that stamp. On a steady 100 ms grid the
pause must therefore contain ``silence_duration`` plus one block of pure
sub-threshold audio before the rule can fire inside the pause. Speech in the
same block keeps the block above the threshold.

Corpus pieces are split on natural quiet gaps of 400 ms or more. Each piece is
scored whole (latency after the last voiced frame). Pauses of 300, 450, 600
and 800 ms replace the piece's own shorter quiet gaps, using the clip's
quietest 200 ms as room tone. A case is a false cut-off when the rule ends the
turn inside that pause or in the 600 ms after it, before the utterance ends.

This script does not change Assistant's 0.9 s product fallback.

Standard library only, except the optional cross-check, which needs numpy.
"""
import argparse
import array
import hashlib
import importlib
import json
import math
import statistics
import sys
import wave
from pathlib import Path

SCHEMA = "voice-endpoint-simulation/1"
SAMPLE_RATE = 16000
FRAME_SAMPLES = 160  # 10 ms. Every scored block is a whole number of these.
FRAME_US = 10_000
THRESHOLD = 200  # SILENCE_RMS_THRESHOLD, and hermes_voice.py's fallback
MIN_SPEECH_US = 300_000  # AudioRecorder._min_speech_duration
MAX_DIP_US = 300_000  # AudioRecorder._max_dip_tolerance
MAX_WAIT_US = 15_000_000  # AudioRecorder._max_wait
MAX_RECORDING_US = 120_000_000  # hermes_voice.py fallback for max_recording_seconds
SPLIT_GAP_MS = 400
MIN_PIECE_FRAMES = 80
TONE_FRAMES = 20
LEAD_FRAMES = 30
TRAIL_FRAMES = 250
PHASES = 10
ATTRIBUTION_WINDOW_US = 600_000
DEFAULT_DURATIONS = (0.4, 0.5, 0.6, 0.7, 0.9)
DEFAULT_PAUSES = (300, 450, 600, 800)
BASELINE_SECONDS = 0.9


class EndpointRule:
    """``_track_speech`` and ``_should_auto_stop`` from Hermes 1.0.0.

    Hermes uses 0.0 as "unset". Block times here start at one block, so 0
    remains a safe sentinel.
    """

    def __init__(self, silence_duration_us, *, threshold=THRESHOLD, ties_fire=True):
        self.silence_duration = silence_duration_us
        self.threshold = threshold
        self.ge = (lambda a, b: a >= b) if ties_fire else (lambda a, b: a > b)
        self.has_spoken = False
        self.speech_start = self.dip_start = self.silence_start = 0
        self.resume_start = self.resume_dip_start = 0

    def track_speech(self, rms, now):
        ge = self.ge
        if rms > self.threshold:
            self.dip_start = 0
            if self.speech_start == 0:
                self.speech_start = now
            elif not self.has_spoken and ge(now - self.speech_start, MIN_SPEECH_US):
                self.has_spoken = True
            if not self.has_spoken:
                self.silence_start = 0
            else:
                # Resumed speech clears the silence timer only after it has
                # lasted _min_speech_duration, and a short dip does not cancel it.
                self.resume_dip_start = 0
                if self.resume_start == 0:
                    self.resume_start = now
                elif ge(now - self.resume_start, MIN_SPEECH_US):
                    self.silence_start = 0
                    self.resume_start = 0
        elif self.has_spoken:
            if self.resume_start > 0:
                if self.resume_dip_start == 0:
                    self.resume_dip_start = now
                elif ge(now - self.resume_dip_start, MAX_DIP_US):
                    self.resume_start = 0
                    self.resume_dip_start = 0
        elif self.speech_start > 0:
            if self.dip_start == 0:
                self.dip_start = now
            elif ge(now - self.dip_start, MAX_DIP_US):
                self.speech_start = 0
                self.dip_start = 0

    def should_auto_stop(self, rms, now):
        elapsed = now  # the recorder's _start_time is the start of the first block
        if self.has_spoken and rms <= self.threshold:
            if self.silence_start == 0:
                self.silence_start = now
            elif self.ge(now - self.silence_start, self.silence_duration):
                return True
        elif not self.has_spoken and self.ge(elapsed, MAX_WAIT_US):
            return True
        return self.ge(elapsed, MAX_RECORDING_US)


def endpoint_time(block_rms, block_us, silence_duration_us, *, ties_fire=True):
    """End time of the block on which the rule stops, or None."""
    rule = EndpointRule(silence_duration_us, ties_fire=ties_fire)
    for index, rms in enumerate(block_rms):
        now = (index + 1) * block_us  # a block is delivered when its last sample exists
        rule.track_speech(rms, now)
        if rule.should_auto_stop(rms, now):
            return now
    return None


def read_wav(path):
    with wave.open(str(path), "rb") as stream:
        if (stream.getnchannels(), stream.getsampwidth(), stream.getframerate()) != (1, 2, SAMPLE_RATE):
            raise ValueError(f"{path}: expected mono 16-bit PCM at {SAMPLE_RATE} Hz")
        payload = stream.readframes(stream.getnframes())
    samples = array.array("h")
    samples.frombytes(payload)
    if sys.byteorder == "big":
        samples.byteswap()
    return samples


def load_clip(clip_id, samples):
    count = len(samples) // FRAME_SAMPLES
    energies = [sum(v * v for v in samples[i * FRAME_SAMPLES:(i + 1) * FRAME_SAMPLES]) for i in range(count)]
    clip = {"id": clip_id, "samples": samples, "energy": energies}
    clip["rms"] = [math.sqrt(e / FRAME_SAMPLES) for e in energies]
    clip["tone"] = quietest_window(energies)
    return clip


def quietest_window(energies, width=TONE_FRAMES):
    """Frame indices of the quietest ``width`` consecutive frames (room tone)."""
    if len(energies) < width:
        raise ValueError("clip is too short to supply room tone")
    window = sum(energies[:width])
    best, best_start = window, 0
    for start in range(1, len(energies) - width + 1):
        window += energies[start + width - 1] - energies[start - 1]
        if window < best:
            best, best_start = window, start
    tone = list(range(best_start, best_start + width))
    if max(energies[i] for i in tone) / FRAME_SAMPLES > THRESHOLD ** 2:
        raise ValueError("room tone is above the silence threshold")
    return tone


def voiced_span(rms):
    voiced = [i for i, value in enumerate(rms) if value > THRESHOLD]
    return (voiced[0], voiced[-1]) if voiced else None


def quiet_runs(rms, first, last, min_frames):
    """Maximal quiet runs strictly inside [first, last], as inclusive (start, end)."""
    runs, start = [], None
    for index in range(first, last + 1):
        if rms[index] <= THRESHOLD:
            if start is None:
                start = index
        elif start is not None:
            if index - start >= min_frames:
                runs.append((start, index - 1))
            start = None
    return runs


def split_pieces(clip):
    """Utterances cut at natural quiet gaps of SPLIT_GAP_MS or longer."""
    span = voiced_span(clip["rms"])
    if span is None:
        return []
    first, last = span
    cuts = quiet_runs(clip["rms"], first, last, SPLIT_GAP_MS // 10)
    pieces, begin = [], first
    for gap_start, gap_end in cuts + [(last + 1, last + 1)]:
        end = gap_start - 1
        if end - begin + 1 >= MIN_PIECE_FRAMES:
            pieces.append({"clip": clip["id"], "start": max(0, begin - 3),
                           "end": min(len(clip["rms"]) - 1, end + 3),
                           "first": begin, "last": end})
        begin = gap_end + 1
    return pieces


def pick_boundaries(clip, piece, min_frames=5):
    """Up to three internal gaps: the shortest, the median and the longest."""
    gaps = quiet_runs(clip["rms"], piece["first"], piece["last"], min_frames)
    gaps = [g for g in gaps if piece["first"] < g[0] and g[1] < piece["last"]]
    gaps.sort(key=lambda g: (g[1] - g[0], g[0]))
    if not gaps:
        return []
    chosen = {gaps[0], gaps[len(gaps) // 2], gaps[-1]}
    return sorted(chosen)


def assemble(clip, piece, gap, pause_frames, phase):
    """Room tone, the piece (gap replaced by exactly ``pause_frames``), room tone."""
    tone = clip["tone"]

    def tone_refs(count, offset):
        return [tone[(offset + i) % len(tone)] for i in range(count)]

    refs = tone_refs(LEAD_FRAMES + phase, 0)
    quiet = None
    if gap is None:
        refs += range(piece["start"], piece["end"] + 1)
    else:
        g0, g1 = gap
        refs += range(piece["start"], g0)
        q0 = len(refs)
        refs += tone_refs(pause_frames, 7)
        quiet = (q0, len(refs) - 1)
        refs += range(g1 + 1, piece["end"] + 1)
    refs += tone_refs(TRAIL_FRAMES, 13)
    while len(refs) % 10:
        refs.append(tone[0])
    last_voiced = max(i for i, ref in enumerate(refs) if clip["rms"][ref] > THRESHOLD)
    return {"refs": refs, "tEnd": (last_voiced + 1) * FRAME_US, "quiet": quiet}


def block_rms_values(clip, case, block_frames):
    energy = [clip["energy"][ref] for ref in case["refs"]]
    if len(energy) % block_frames:
        raise ValueError("audio length is not a whole number of blocks")
    size = block_frames * FRAME_SAMPLES
    return [int(math.sqrt(sum(energy[i:i + block_frames]) / size))
            for i in range(0, len(energy), block_frames)]


def render(clip, case):
    out = array.array("h")
    for ref in case["refs"]:
        out.extend(clip["samples"][ref * FRAME_SAMPLES:(ref + 1) * FRAME_SAMPLES])
    return out


def classify(case, when):
    """ok, cutAtPause, cutAfterResume, early, later, naturalCut, or none."""
    if when is None:
        return "none"
    if when >= case["tEnd"]:
        return "ok"
    if case["quiet"] is None:
        return "naturalCut"
    pause_start = case["quiet"][0] * FRAME_US
    pause_end = (case["quiet"][1] + 1) * FRAME_US
    if when < pause_start:
        return "early"
    if when <= pause_end:
        return "cutAtPause"
    if when <= pause_end + ATTRIBUTION_WINDOW_US:
        return "cutAfterResume"
    return "later"


def percentile(values, p):
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * p / 100) - 1)]


def latency_summary(values_us):
    if not values_us:
        return {"count": 0, "p50Ms": None, "p95Ms": None, "meanMs": None, "maxMs": None}
    ms = [v / 1000 for v in values_us]
    return {"count": len(ms), "p50Ms": round(percentile(ms, 50), 1), "p95Ms": round(percentile(ms, 95), 1),
            "meanMs": round(statistics.fmean(ms), 1), "maxMs": round(max(ms), 1)}


def build_cases(clips, pauses_ms):
    pieces = [(clip, piece) for clip in clips for piece in split_pieces(clip)]
    complete = [(clip, assemble(clip, piece, None, 0, ph)) for clip, piece in pieces for ph in range(PHASES)]
    paused = []
    boundaries = 0
    for clip, piece in pieces:
        for gap in pick_boundaries(clip, piece):
            boundaries += 1
            for pause_ms in pauses_ms:
                for ph in range(PHASES):
                    case = assemble(clip, piece, gap, pause_ms // 10, ph)
                    case.update(pauseMs=pause_ms, naturalGapMs=(gap[1] - gap[0] + 1) * 10)
                    paused.append((clip, case))
    return {"pieces": pieces, "complete": complete, "paused": paused, "boundaries": boundaries}


def simulate(clips, durations, pauses_ms, *, block_ms=100, ties_fire=True):
    if block_ms % 10 or block_ms <= 0:
        raise ValueError("block_ms must be a positive multiple of 10")
    block_frames, block_us = block_ms // 10, block_ms * 1000
    built = build_cases(clips, pauses_ms)
    shortest = min(durations)
    # Keep a pause case when the shortest duration does not already end it outside
    # the pause window, so every duration is scored on the same cases.
    eligible = []
    for clip, case in built["paused"]:
        rms = block_rms_values(clip, case, block_frames)
        when = endpoint_time(rms, block_us, round(shortest * 1e6), ties_fire=ties_fire)
        if classify(case, when) not in ("early", "later", "none"):
            eligible.append((case, rms))
    complete = [(case, block_rms_values(clip, case, block_frames)) for clip, case in built["complete"]]
    results = {}
    for duration in durations:
        us = round(duration * 1e6)
        latencies, natural, none = [], 0, 0
        for case, rms in complete:
            when = endpoint_time(rms, block_us, us, ties_fire=ties_fire)
            state = classify(case, when)
            if state == "ok":
                latencies.append(when - case["tEnd"])
            elif state == "naturalCut":
                natural += 1
            else:
                none += 1
        by_pause = {}
        for pause_ms in pauses_ms:
            group = [(c, r) for c, r in eligible if c["pauseMs"] == pause_ms]
            counts = {"cutAtPause": 0, "cutAfterResume": 0}
            for case, rms in group:
                state = classify(case, endpoint_time(rms, block_us, us, ties_fire=ties_fire))
                if state in counts:
                    counts[state] += 1
            cut = counts["cutAtPause"] + counts["cutAfterResume"]
            by_pause[str(pause_ms)] = {
                "cases": len(group), "cutOffs": cut,
                "cutOffRate": round(cut / len(group), 4) if group else None, **counts}
        results[str(duration)] = {
            "complete": {"cases": len(complete), "naturalCutOffs": natural, "noEndpoint": none,
                         "latency": latency_summary(latencies)},
            "pauses": by_pause}
    return {"results": results,
            "corpus": {"clips": len(clips), "pieces": len(built["pieces"]), "boundaries": built["boundaries"],
                       "phases": PHASES, "completeCases": len(complete), "pauseCases": len(built["paused"]),
                       "eligiblePauseCases": len(eligible)}}


def gap_census(clips):
    """Natural internal quiet gaps, and how many are at least each length."""
    gaps, speech_frames = [], 0
    for clip in clips:
        span = voiced_span(clip["rms"])
        if span is None:
            continue
        speech_frames += span[1] - span[0] + 1
        gaps += [(b - a + 1) * 10 for a, b in quiet_runs(clip["rms"], span[0], span[1], 4)]
    return {"speechSeconds": round(speech_frames / 100, 1),
            "internalGaps": len(gaps),
            "gapsAtLeastMs": {str(t): sum(1 for g in gaps if g >= t) for t in (300, 400, 500, 600, 800, 900)}}


def whole_clip_cuts(clips, durations, *, block_ms=100, ties_fire=True):
    """Whole clips the duration cuts at a natural gap, at block phase 0."""
    out = {}
    for duration in durations:
        cut, scored = 0, 0
        for clip in clips:
            span = voiced_span(clip["rms"])
            if span is None:
                continue
            scored += 1
            piece = {"clip": clip["id"], "start": max(0, span[0] - 3),
                     "end": min(len(clip["rms"]) - 1, span[1] + 3)}
            case = assemble(clip, piece, None, 0, 0)
            rms = block_rms_values(clip, case, block_ms // 10)
            when = endpoint_time(rms, block_ms * 1000, round(duration * 1e6), ties_fire=ties_fire)
            cut += classify(case, when) == "naturalCut"
        out[str(duration)] = {"clipsCut": cut, "clips": scored}
    return out


def recommend(results, durations, pauses=(300, 450), baseline=BASELINE_SECONDS):
    """Lowest duration whose cut-off count on each pause is no higher than baseline."""
    if str(baseline) not in results:
        raise KeyError(f"baseline {baseline} is not in the results")
    base = results[str(baseline)]["pauses"]
    chosen = None
    for duration in sorted(durations):
        pauses_at = results[str(duration)]["pauses"]
        if all(pauses_at[str(p)]["cutOffs"] <= base[str(p)]["cutOffs"] for p in pauses):
            chosen = duration
            break
    return {"seconds": chosen, "baselineSeconds": baseline, "pausesMs": list(pauses)}


def hermes_identity(tree):
    stamp_path = Path(tree) / "install-stamp.json"
    if not stamp_path.is_file():
        return None
    stamp = json.loads(stamp_path.read_text(encoding="utf-8-sig"))
    return {"version": stamp.get("baseVersion"), "commit": stamp.get("commit")}


def load_hermes_recorder(tree):
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(tree))
    return importlib.import_module("speech.voice.mode")


def crosscheck(tree, clips, durations, pauses_ms, *, block_ms=100, ties_fire=True, sample=40):
    """Drive the real AudioRecorder methods and compare them with the port."""
    import numpy as np
    mode = load_hermes_recorder(tree)
    if mode.SILENCE_RMS_THRESHOLD != THRESHOLD:
        raise ValueError(f"managed threshold is {mode.SILENCE_RMS_THRESHOLD}, port uses {THRESHOLD}")
    built = build_cases(clips, pauses_ms)
    pool = built["complete"] + built["paused"]
    if not sample or sample >= len(pool):
        chosen = pool
    else:
        chosen = pool[:: max(1, len(pool) // sample)][:sample]
    block_us, size = block_ms * 1000, block_ms * 16
    skew = 1 + (1e-9 if ties_fire else -1e-9)
    mismatches, checked = [], 0
    for clip, case in chosen:
        audio = np.frombuffer(render(clip, case).tobytes(), dtype="<i2")
        real_rms = [int(mode._rms(np, audio[i:i + size].reshape(-1, 1))) for i in range(0, len(audio), size)]
        port_rms = block_rms_values(clip, case, block_ms // 10)
        for duration in durations:
            rec = mode.AudioRecorder()
            rec._silence_duration = duration
            rec._silence_threshold = THRESHOLD
            rec._start_time = 0.0
            real_when = None
            for index, rms in enumerate(real_rms):
                now = (index + 1) * block_us / 1e6 * skew
                rec._track_speech(rms, now)
                if rec._should_auto_stop(rms, now):
                    real_when = (index + 1) * block_us
                    break
            port_when = endpoint_time(port_rms, block_us, round(duration * 1e6), ties_fire=ties_fire)
            checked += 1
            if real_rms != port_rms or real_when != port_when:
                mismatches.append({"clip": clip["id"], "duration": duration, "real": real_when,
                                   "port": port_when, "rmsEqual": real_rms == port_rms})
    return {"checked": checked, "mismatches": len(mismatches), "first": mismatches[:3]}


def load_clips(directory):
    paths = sorted(Path(directory).glob("*.wav"))
    if not paths:
        raise FileNotFoundError(f"no .wav clips in {directory}")
    return [load_clip(path.stem, read_wav(path)) for path in paths]


def fingerprint(directory):
    digest = hashlib.sha256()
    paths = sorted(Path(directory).glob("*.wav"))
    for path in paths:
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    return {"files": len(paths), "sha256": digest.hexdigest()}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--clips", required=True, type=Path, help="folder of mono 16-bit 16 kHz WAV clips")
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--overwrite", action="store_true")
    parser.add_argument("--hermes-tree", type=Path, help="managed hermes-agent tree for the cross-check")
    parser.add_argument("--durations", default=",".join(str(d) for d in DEFAULT_DURATIONS))
    parser.add_argument("--pauses", default=",".join(str(p) for p in DEFAULT_PAUSES), help="milliseconds")
    parser.add_argument("--block-ms", type=int, default=100, help="steady remote-audio frame (phone sends 100 ms)")
    parser.add_argument("--crosscheck-sample", type=int, default=40, help="0 checks every built case")
    args = parser.parse_args(argv)
    if args.out.exists() and not args.overwrite:
        parser.error(f"{args.out} exists; pass --overwrite to replace it")
    try:
        durations = [float(v) for v in args.durations.split(",") if v]
        pauses = [int(v) for v in args.pauses.split(",") if v]
        clips = load_clips(args.clips)
        report = {
            "schema": SCHEMA,
            "config": {
                "thresholdRms": THRESHOLD, "blockMs": args.block_ms, "sampleRate": SAMPLE_RATE,
                "durationsSeconds": durations, "pausesMs": pauses, "splitGapMs": SPLIT_GAP_MS,
                "attributionWindowMs": ATTRIBUTION_WINDOW_US // 1000, "baselineSeconds": BASELINE_SECONDS,
                "minSpeechMs": MIN_SPEECH_US // 1000, "maxDipMs": MAX_DIP_US // 1000,
                "timer": "first sub-threshold block arms at its end; a later block stops once the gap reaches silence_duration"},
            "clips": fingerprint(args.clips),
            "census": gap_census(clips)}
        for name, ties in (("tiesFire", True), ("tiesWait", False)):
            sim = simulate(clips, durations, pauses, block_ms=args.block_ms, ties_fire=ties)
            report[name] = {**sim, "wholeClipNaturalCuts": whole_clip_cuts(
                clips, durations, block_ms=args.block_ms, ties_fire=ties),
                "recommended": recommend(sim["results"], durations)}
        if args.hermes_tree:
            identity = hermes_identity(args.hermes_tree)
            if identity:
                report["hermes"] = identity
            report["crosscheck"] = crosscheck(
                args.hermes_tree, clips, durations, pauses, block_ms=args.block_ms,
                sample=args.crosscheck_sample)
    except (OSError, ValueError, ImportError, KeyError) as exc:
        parser.exit(2, f"error: {exc}\n")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_bytes((json.dumps(report, indent=2) + "\n").encode("utf-8"))
    if report.get("crosscheck", {}).get("mismatches"):
        parser.exit(2, f"cross-check mismatches: {report['crosscheck']['mismatches']}\n")
    print(f"wrote {args.out}")
    rec = report["tiesFire"]["recommended"]
    print(f"recommended {rec['seconds']} s against {rec['baselineSeconds']} s on pauses {rec['pausesMs']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
