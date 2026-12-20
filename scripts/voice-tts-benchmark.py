#!/usr/bin/env python3
"""Measure Pocket TTS engines on one host and score their audio with Parakeet.

Three steps, each run in the interpreter that has the dependencies it needs:

  render  (pocket-tts venv)  load, warm up, then time each fixed prompt. Writes
                             WAV files and a JSON record per engine.
  score   (sherpa-onnx venv) transcribe each WAV with the installed Parakeet
                             engine (read-only model root) and add word error rate.
  report  (stdlib only)      aggregate engines, apply the decision rule, write the receipt.

Only ``report``'s functions are imported by the tests, so this module must stay
importable without torch, numpy or sherpa-onnx.
"""
import argparse
import json
import math
import os
from pathlib import Path
import re
import sys
import time

# Fixed prompts. Each covers one of the cases the qualification asks for.
PROMPTS = [
    {"id": "short-ack", "text": "Okay, I'm here."},
    {"id": "short-yes", "text": "Yes, that works."},
    {"id": "name-greeting", "text": "Good morning, Mizuki."},
    {"id": "name-and-time", "text": "Call Arjun Patel at seven forty five."},
    {"id": "date", "text": "The meeting moved to March third."},
    {"id": "numbers", "text": "It costs 1,249 dollars and 50 cents."},
    {"id": "question", "text": "Would you like me to open the report now?"},
    {"id": "two-sentences", "text": "The build passed. Tests are running now, and I will tell you when they finish."},
    {"id": "no-punctuation", "text": "remember to bring the charger tomorrow"},
    {"id": "version", "text": "Version four point zero point one is ready for review."},
    {"id": "file-path", "text": "The file was saved to the desktop folder."},
    {"id": "single-word", "text": "Done"},
]

# Decision rule. Latency must be clearly below the current baseline, and accuracy
# must not be worse by more than the margin. Both are fixed before any measurement.
LATENCY_MAX_RATIO = 0.8        # candidate p95 must be at most 80% of baseline p95
WER_MAX_REGRESSION = 0.02      # candidate WER may exceed baseline by at most 2 points
SILENCE_THRESHOLD = 1e-3       # peak amplitude that counts as non-silent audio
THREADS = 8


# ---------------------------------------------------------------- pure functions

_NUMBER_WORDS = ("zero one two three four five six seven eight nine ten eleven twelve thirteen "
                 "fourteen fifteen sixteen seventeen eighteen nineteen").split()
_TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split()


def number_words(value):
    """Spell a non-negative integer below one million in English words."""
    if value < 20:
        return _NUMBER_WORDS[value]
    if value < 100:
        tens, ones = divmod(value, 10)
        return _TENS[tens - 2] + ("" if ones == 0 else " " + _NUMBER_WORDS[ones])
    if value < 1000:
        hundreds, rest = divmod(value, 100)
        return _NUMBER_WORDS[hundreds] + " hundred" + ("" if rest == 0 else " " + number_words(rest))
    thousands, rest = divmod(value, 1000)
    return number_words(thousands) + " thousand" + ("" if rest == 0 else " " + number_words(rest))


def normalize(text):
    """Lowercase, spell out digits and drop punctuation so both sides compare as words."""
    text = text.lower().replace(",", "").replace("-", " ")
    text = re.sub(r"\d+", lambda match: number_words(int(match.group())) if len(match.group()) < 7
                  else " ".join(_NUMBER_WORDS[int(ch)] for ch in match.group()), text)
    text = re.sub(r"[^a-z\s]", " ", text)
    return text.split()


def word_error_rate(reference, hypothesis):
    """Word-level Levenshtein distance divided by the reference length."""
    ref, hyp = normalize(reference), normalize(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    previous = list(range(len(hyp) + 1))
    for i, ref_word in enumerate(ref, 1):
        current = [i]
        for j, hyp_word in enumerate(hyp, 1):
            cost = 0 if ref_word == hyp_word else 1
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost))
        previous = current
    return previous[-1] / len(ref)


def nearest_rank(values, fraction):
    """Nearest-rank percentile. With 12 prompts, p95 is the largest value; say so in the receipt."""
    ordered = sorted(values)
    if not ordered:
        raise ValueError("no samples")
    return ordered[max(0, math.ceil(fraction * len(ordered)) - 1)]


def summarize_engine(record):
    """Reduce one engine's per-prompt rows to the numbers the decision uses."""
    rows = [row for row in record["prompts"] if row.get("error") is None]
    firsts = [row["first_ms"] for row in rows]
    wers = [row["wer"] for row in rows if row.get("wer") is not None]
    rtfs = [row["rtf"] for row in rows]
    return {
        "label": record["label"],
        "package": record["package"],
        "version": record["version"],
        "load_ms": record["load_ms"],
        "prompt_ms": record["prompt_ms"],
        "warmup_ms": record["warmup_ms"],
        "peak_rss_mb": record["peak_rss_mb"],
        "threads": record["threads"],
        "prompts_ok": len(rows),
        "prompts_failed": len(record["prompts"]) - len(rows),
        "first_ms_p95": nearest_rank(firsts, 0.95) if firsts else None,
        "first_ms_mean": sum(firsts) / len(firsts) if firsts else None,
        "rtf_mean": sum(rtfs) / len(rtfs) if rtfs else None,
        "wer_mean": sum(wers) / len(wers) if wers else None,
        "wer_scored": len(wers),
    }


def decide(candidate, baseline):
    """Recommend the candidate only when latency is clearly lower and accuracy is not worse."""
    reasons = []
    if candidate["first_ms_p95"] is None or baseline["first_ms_p95"] is None:
        return {"recommend": False, "reasons": ["missing latency samples"]}
    ratio = candidate["first_ms_p95"] / baseline["first_ms_p95"]
    latency_ok = ratio <= LATENCY_MAX_RATIO
    if not latency_ok:
        reasons.append(f"p95 first audio {candidate['first_ms_p95']:.0f} ms is {ratio:.2f}x baseline; needs <= {LATENCY_MAX_RATIO}")
    if candidate["wer_mean"] is None or baseline["wer_mean"] is None:
        wer_ok = False
        reasons.append("missing WER scores")
    else:
        delta = candidate["wer_mean"] - baseline["wer_mean"]
        wer_ok = delta <= WER_MAX_REGRESSION + 1e-9  # float subtraction must not flip the boundary
        if not wer_ok:
            reasons.append(f"WER is {delta * 100:.1f} points worse; limit {WER_MAX_REGRESSION * 100:.0f}")
    if candidate["prompts_failed"]:
        reasons.append(f"{candidate['prompts_failed']} prompt(s) failed to render")
    recommend = latency_ok and wer_ok and not candidate["prompts_failed"]
    return {"recommend": recommend, "latency_ratio": ratio, "latency_ok": latency_ok,
            "wer_ok": wer_ok, "reasons": reasons or ["passes latency and accuracy gates"]}


# ---------------------------------------------------------------- render step

def render_engine(args):
    import numpy as np
    import psutil
    import soundfile as sf
    import torch
    from pocket_tts import TTSModel
    import importlib.metadata as metadata

    torch.set_num_threads(THREADS)
    process = psutil.Process()
    peak = lambda: process.memory_info().peak_wset / (1024 * 1024)
    root = Path(args.root)
    language = args.language
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)

    started = time.perf_counter()
    model = TTSModel.load_model(config=root / "model/config.yaml")
    load_ms = (time.perf_counter() - started) * 1000
    preset = root / "model/languages" / language / "embeddings/alba.safetensors"
    started = time.perf_counter()
    state = model.get_state_for_audio_prompt(preset)
    prompt_ms = (time.perf_counter() - started) * 1000
    sample_rate = model.sample_rate

    def render(text):
        """Return (first_non_silent_ms, total_ms, samples) using the public streaming API."""
        begin = time.perf_counter()
        first = None
        pieces = []
        for chunk in model.generate_audio_stream(state, text):
            array = np.asarray(chunk.detach().cpu().numpy(), dtype=np.float32).reshape(-1)
            if first is None and array.size and float(np.abs(array).max()) > SILENCE_THRESHOLD:
                first = (time.perf_counter() - begin) * 1000
            pieces.append(array)
        total = (time.perf_counter() - begin) * 1000
        audio = np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.float32)
        return first, total, audio

    started = time.perf_counter()
    render(PROMPTS[0]["text"])  # warm-up: not scored
    warmup_ms = (time.perf_counter() - started) * 1000

    rows = []
    for index, prompt in enumerate(PROMPTS):
        row = {"id": prompt["id"], "text": prompt["text"]}
        try:
            first, total, audio = render(prompt["text"])
            if first is None or audio.size < 960:
                raise RuntimeError("silent or empty audio")
            seconds = audio.size / sample_rate
            wav = out / f"{index:02d}-{prompt['id']}.wav"
            sf.write(str(wav), audio, sample_rate, subtype="PCM_16")
            row.update(first_ms=round(first, 1), total_ms=round(total, 1), audio_s=round(seconds, 3),
                       rtf=round((total / 1000) / seconds, 4), wav=str(wav), error=None)
        except Exception as error:  # a failed prompt is a failed turn, never silently dropped
            row.update(first_ms=None, total_ms=None, audio_s=None, rtf=None, wav=None, error=str(error)[:200])
        rows.append(row)

    record = {
        "label": args.label,
        "package": "pocket-tts",
        "version": metadata.version("pocket-tts"),
        "language": language,
        "voice": "alba (preset)",
        "sample_rate": sample_rate,
        "threads": torch.get_num_threads(),
        "torch": torch.__version__,
        "load_ms": round(load_ms, 1),
        "prompt_ms": round(prompt_ms, 1),
        "warmup_ms": round(warmup_ms, 1),
        "peak_rss_mb": round(peak(), 1),
        "prompts": rows,
    }
    (out / "render.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    print(json.dumps({"label": args.label, "load_ms": record["load_ms"], "peak_rss_mb": record["peak_rss_mb"]}))


# ---------------------------------------------------------------- score step

def score_engine(args):
    import importlib.util
    engine_source = Path(args.stt_source)
    spec = importlib.util.spec_from_file_location("hermes_voice_stt", engine_source)
    stt = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(stt)
    if not stt.is_available():
        raise SystemExit("Parakeet Ultra is not installed under ASSISTANT_SPEECH_MODELS_ROOT.")
    engine = stt.ParakeetEngine()
    out = Path(args.render_dir)
    record = json.loads((out / "render.json").read_text(encoding="utf-8"))
    engine.warm()
    for row in record["prompts"]:
        if row.get("wav") is None:
            continue  # a failed render was already counted as a failure
        # Resolve from the render directory so scoring does not depend on the caller's working directory.
        hypothesis = engine.transcribe_file(out / Path(row["wav"]).name)
        row["heard"] = hypothesis
        row["wer"] = round(word_error_rate(row["text"], hypothesis), 4)
    (out / "scored.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    print(json.dumps({"label": record["label"], "scored": sum(1 for r in record["prompts"] if r.get("wer") is not None)}))


# ---------------------------------------------------------------- report step

def report(args):
    candidate_label, baseline_label = args.candidate, args.baseline
    records = {}
    for path in args.scored:
        record = json.loads(Path(path).read_text(encoding="utf-8"))
        records[record["label"]] = summarize_engine(record)
    candidate, baseline = records[candidate_label], records[baseline_label]
    decision = decide(candidate, baseline)
    receipt = {
        "host": os.environ.get("PROCESSOR_IDENTIFIER", "unknown CPU"),
        "threads": THREADS,
        "prompts": PROMPTS,
        "rules": {"latency_max_ratio": LATENCY_MAX_RATIO, "wer_max_regression": WER_MAX_REGRESSION,
                  "p95_method": "nearest rank; with 12 prompts this equals the slowest prompt"},
        "baseline": baseline_label,
        "candidate": candidate_label,
        "engines": list(records.values()),
        "decision": decision,
        "not_measured": ["similarity to the reference voice (cloning weights are gated)",
                         "real phone-to-Windows latency", "cold-start beyond one process load",
                         "sustained load and concurrent ASR/TTS residency"],
    }
    target = Path(args.receipt)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(decision, indent=2))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    render = sub.add_parser("render")
    render.add_argument("--root", required=True)
    render.add_argument("--language", required=True)
    render.add_argument("--label", required=True)
    render.add_argument("--out", required=True)
    score = sub.add_parser("score")
    score.add_argument("--render-dir", required=True)
    score.add_argument("--stt-source", required=True)
    rep = sub.add_parser("report")
    rep.add_argument("--scored", nargs="+", required=True)
    rep.add_argument("--candidate", required=True)
    rep.add_argument("--baseline", required=True)
    rep.add_argument("--receipt", required=True)
    args = parser.parse_args(argv)
    if args.command == "render":
        render_engine(args)
    elif args.command == "score":
        score_engine(args)
    else:
        report(args)


if __name__ == "__main__":
    sys.exit(main())
