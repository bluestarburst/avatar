#!/usr/bin/env python3
"""Reproducible ASR comparison for Avatar voice turns (plan step 6).

Every engine transcribes the same manifest files. Two measurements are kept apart:

* offline engines: wall-clock decode of a complete file after one warm-up. This is
  post-endpoint decode cost, not streaming latency.
* streaming engines: residual time from the last audio segment handed to the engine
  until the final transcript is returned, plus partial stability across the partial
  hypotheses the engine emitted.

Noise is labelled by source. ``synthetic`` clips come from ``synthesize`` (AR(1) fan
noise or tiled babble mixed at a stated SNR). ``real`` clips must be recorded by the
user and listed in a manifest; this script never fabricates them. The gate can pass
only when real noisy clips are present for both the baseline and the candidate.

Usage:
  voice-asr-evaluation.py synthesize --clean clean.json --out-dir DIR
  voice-asr-evaluation.py run --manifest manifest.json --engine ID [--engine ID ...] \
      --out report.json [--baseline ID]

Import-time dependencies are standard library only. Engine adapters import their own
packages lazily and load only model directories that already exist locally. Nothing is
downloaded: HF_HUB_OFFLINE=1 is set before any Hugging Face import.
"""
import argparse
import array
import hashlib
import importlib.util
import json
import math
import os
import platform
import random
import re
import statistics
import sys
import threading
import time
import wave
from pathlib import Path

SCHEMA_MANIFEST = "voice-asr-manifest/1"
SCHEMA_REPORT = "voice-asr-evaluation/1"
SAMPLE_RATE = 16000
NOISE_SOURCES = ("none", "synthetic", "real")
BABBLE_SOURCES = 4  # asr.py mixed four other clips
REPO_STT_DIR = Path(__file__).resolve().parents[1] / "apps" / "desktop" / "src-tauri" / "src"
DEFAULT_CONDITIONS = "fan10,fan5,babble10"
DEFAULT_THRESHOLDS = {
    # Harness defaults, not values from the plan. Pass --max-clean-regression-pp and
    # friends to change them, and record the values used with the report.
    "maxCleanRegressionPp": 0.5,
    "minNoisyImprovementPp": 1.0,
    "residualBudgetMs": 150.0,  # plan step 1 budget for residual ASR
}
SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SYNTHETIC_CONDITION = re.compile(r"^(fan|babble)(\d{1,2})$")
LANGUAGE_TAG = re.compile(r"<[a-z]{2,3}[-_][A-Za-z]{2,4}>")


# ---------------------------------------------------------------- text metrics

def normalize_words(text):
    # Same normalisation as the baseline asr.py so WER stays comparable.
    return re.findall(r"[a-z0-9]+", text.lower().replace("'", "").replace("’", ""))


def strip_language_tags(text):
    """Drop Nemotron-style language tags such as <en-US> from transcripts."""
    return LANGUAGE_TAG.sub("", text).strip()


def word_errors(reference, hypothesis):
    """Word-level Levenshtein distance: substitutions, insertions and deletions."""
    previous = list(range(len(hypothesis) + 1))
    for i, ref in enumerate(reference, 1):
        current = [i]
        for j, hyp in enumerate(hypothesis, 1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ref != hyp)))
        previous = current
    return previous[-1]


def contains_phrase(words, phrase):
    size = len(phrase)
    return size > 0 and any(words[i:i + size] == phrase for i in range(len(words) - size + 1))


def common_prefix_length(left, right):
    count = 0
    for a, b in zip(left, right):
        if a != b:
            break
        count += 1
    return count


def partial_stability(partials, final_text):
    """Stability of cumulative partial hypotheses, in normalised words.

    ``revisions`` counts updates that changed a word already emitted. ``meanPrefixOfFinal``
    is the average share of the final words that each partial already held as a leading
    prefix. Punctuation, case and language tags are ignored.
    """
    hypotheses = [normalize_words(strip_language_tags(p)) for p in partials]
    final = normalize_words(strip_language_tags(final_text))
    revisions = sum(1 for before, after in zip(hypotheses, hypotheses[1:]) if after[:len(before)] != before)
    ratios = [common_prefix_length(h, final) / len(final) for h in hypotheses] if final else []
    return {
        "updates": len(hypotheses),
        "transitions": max(0, len(hypotheses) - 1),
        "revisions": revisions,
        "meanPrefixOfFinal": round(statistics.fmean(ratios), 4) if ratios else None,
    }


def pool_stability(items):
    transitions = sum(item["transitions"] for item in items)
    revisions = sum(item["revisions"] for item in items)
    ratios = [item["meanPrefixOfFinal"] for item in items if item["meanPrefixOfFinal"] is not None]
    return {
        "utterances": len(items),
        "updates": sum(item["updates"] for item in items),
        "transitions": transitions,
        "revisions": revisions,
        "revisionRate": round(revisions / transitions, 4) if transitions else None,
        "meanPrefixOfFinal": round(statistics.fmean(ratios), 4) if ratios else None,
    }


def percentile(values, p):
    """Nearest-rank percentile, the same rule as scripts/voice-turn-report.py."""
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * p / 100) - 1)]


def timing_summary(values):
    if not values:
        return {"count": 0, "p50Ms": None, "p95Ms": None, "meanMs": None}
    return {
        "count": len(values),
        "p50Ms": round(percentile(values, 50), 1),
        "p95Ms": round(percentile(values, 95), 1),
        "meanMs": round(statistics.fmean(values), 1),
    }


def ratio_pct(part, whole):
    return round(100.0 * part / whole, 2) if whole else None


# ---------------------------------------------------------------- audio and synthetic noise

def _samples_from_bytes(payload):
    samples = array.array("h")
    samples.frombytes(payload)
    if sys.byteorder == "big":
        samples.byteswap()
    return samples


def read_wav(path):
    """Mono 16-bit PCM at 16 kHz only. Other formats fail instead of being resampled silently."""
    with wave.open(str(path), "rb") as stream:
        if (stream.getnchannels(), stream.getsampwidth(), stream.getframerate()) != (1, 2, SAMPLE_RATE):
            raise ValueError(f"{path}: expected mono 16-bit PCM at {SAMPLE_RATE} Hz")
        payload = stream.readframes(stream.getnframes())
    return _samples_from_bytes(payload)


def write_wav(path, samples):
    payload = array.array("h", samples)  # copies, so byteswapping never touches the input
    if sys.byteorder == "big":
        payload.byteswap()
    with wave.open(str(path), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(SAMPLE_RATE)
        stream.writeframes(payload.tobytes())


def synthetic_fan(length, rng):
    """asr.py recipe: first-order low-pass of white noise, lfilter([1], [1, -0.94])."""
    out = [0.0] * length
    state = 0.0
    for i in range(length):
        state = rng.gauss(0.0, 1.0) + 0.94 * state
        out[i] = state
    return out


def babble(sources, length):
    """Sum of sources tiled cyclically to the clip length, as numpy.resize does in asr.py."""
    total = [0.0] * length
    for source in sources:
        size = len(source)
        for k in range(length):
            total[k] += source[k % size]
    return total


def _power(values):
    return sum(v * v for v in values) / len(values) if len(values) else 0.0


def mix_at_snr(clean, noise, snr_db):
    """Scale noise so the clean-to-noise power ratio equals snr_db, then avoid clipping."""
    if len(noise) != len(clean):
        raise ValueError("noise must match the clean clip length")
    clean_power, noise_power = _power(clean), _power(noise)
    if clean_power == 0 or noise_power == 0:
        raise ValueError("cannot mix silent audio")
    gain = math.sqrt(clean_power / noise_power) * 10 ** (-snr_db / 20)
    mixed = [c + gain * n for c, n in zip(clean, noise)]
    peak = max(abs(v) for v in mixed)
    scale = min(1.0, 32767.0 / peak) if peak else 1.0
    return array.array("h", (max(-32768, min(32767, round(v * scale))) for v in mixed))


def parse_condition(name):
    match = SYNTHETIC_CONDITION.match(name)
    if not match:
        raise ValueError(f"Unknown synthetic condition {name!r}; use fanNN or babbleNN, for example fan10")
    return match.group(1), int(match.group(2))


# ---------------------------------------------------------------- manifests

def validate_utterances(utterances):
    """Check every entry and return {condition: noiseSource}. Raises ValueError on the first problem."""
    seen = set()
    sources = {}
    for utterance in utterances:
        if not isinstance(utterance, dict):
            raise ValueError("each utterance must be an object")
        uid = utterance.get("id")
        if not isinstance(uid, str) or not SAFE_ID.match(uid):
            raise ValueError(f"Invalid utterance id {uid!r}")
        if uid in seen:
            raise ValueError(f"Duplicate utterance id {uid!r}")
        seen.add(uid)
        audio = utterance.get("audio")
        if (not isinstance(audio, str) or not audio or audio.startswith(("/", "\\"))
                or re.match(r"^[A-Za-z]:", audio) or ".." in re.split(r"[\\/]", audio)):
            raise ValueError(f"{uid}: audio must be a relative path inside the manifest directory")
        if not isinstance(utterance.get("text"), str):
            raise ValueError(f"{uid}: text must be a string (empty for silence)")
        for field in ("speaker", "condition"):
            if not isinstance(utterance.get(field), str) or not utterance[field].strip():
                raise ValueError(f"{uid}: {field} is required")
        source = utterance.get("noiseSource")
        if source not in NOISE_SOURCES:
            raise ValueError(f"{uid}: noiseSource must be one of {NOISE_SOURCES}")
        noise = utterance.get("noise")
        if source == "none" and noise is not None:
            raise ValueError(f"{uid}: clean clips must not carry noise metadata")
        if source == "synthetic":
            snr = noise.get("snrDb") if isinstance(noise, dict) else None
            if (not isinstance(noise, dict) or noise.get("kind") not in ("fan", "babble")
                    or type(snr) is not int):
                raise ValueError(f"{uid}: synthetic clips need noise.kind (fan|babble) and integer noise.snrDb")
        if source == "real" and noise is not None and not isinstance(noise, dict):
            raise ValueError(f"{uid}: real noise metadata must be an object")
        key_terms = utterance.get("keyTerms", [])
        if not isinstance(key_terms, list) or not all(isinstance(t, str) for t in key_terms):
            raise ValueError(f"{uid}: keyTerms must be a list of strings")
        condition = utterance["condition"]
        if sources.setdefault(condition, source) != source:
            raise ValueError(f"Condition {condition!r} mixes noise sources")
    return sources


def _write_json(path, data):
    Path(path).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def load_manifest(path):
    """Return (manifest, root_directory, sha256 of the manifest file)."""
    path = Path(path)
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or data.get("schema") != SCHEMA_MANIFEST:
        raise ValueError(f"{path}: expected schema {SCHEMA_MANIFEST}")
    utterances = data.get("utterances")
    if not isinstance(utterances, list) or not utterances:
        raise ValueError(f"{path}: utterances must be a non-empty list")
    validate_utterances(utterances)
    root = path.parent
    for utterance in utterances:
        if not (root / utterance["audio"]).is_file():
            raise FileNotFoundError(f"{utterance['id']}: missing audio file {utterance['audio']}")
    return data, root, hashlib.sha256(raw).hexdigest()


def synthesize(clean_manifest, out_dir, *, seed, conditions):
    """Write labelled synthetic variants of clean clips into an empty output directory."""
    clean, root, digest = load_manifest(clean_manifest)
    utterances = clean["utterances"]
    if any(u["noiseSource"] != "none" for u in utterances):
        raise ValueError("synthesize needs clean input: every utterance must have noiseSource none")
    parsed = [parse_condition(name) for name in conditions]
    if any(kind == "babble" for kind, _ in parsed) and len(utterances) < BABBLE_SOURCES + 1:
        raise ValueError(f"babble needs at least {BABBLE_SOURCES + 1} clean clips to draw sources from")
    out_dir = Path(out_dir)
    target = out_dir / "manifest.json"
    planned = [f"{u['id']}.wav" for u in utterances]
    planned += [f"{u['id']}-{name}.wav" for u in utterances for name in conditions]
    existing = [name for name in planned + ["manifest.json"] if (out_dir / name).exists()]
    if existing:
        raise FileExistsError(f"{out_dir} already holds {existing[:3]}; choose an empty output directory")
    out_dir.mkdir(parents=True, exist_ok=True)

    clips = [read_wav(root / u["audio"]) for u in utterances]
    if any(len(samples) == 0 for samples in clips):
        raise ValueError("clean clips must not be empty")
    entries = []
    for index, (utterance, samples) in enumerate(zip(utterances, clips)):
        base = utterance["id"]
        write_wav(out_dir / f"{base}.wav", samples)
        entries.append(dict(utterance, audio=f"{base}.wav"))
        for name in conditions:
            kind, snr = parse_condition(name)
            rng = random.Random(f"{seed}:{base}:{name}")
            if kind == "fan":
                noise, sources = synthetic_fan(len(samples), rng), None
            else:
                others = [j for j in range(len(clips)) if j != index]
                sources = sorted(rng.sample(others, BABBLE_SOURCES))
                noise = babble([clips[j] for j in sources], len(samples))
            uid = f"{base}-{name}"
            write_wav(out_dir / f"{uid}.wav", mix_at_snr(samples, noise, snr))
            entries.append({
                "id": uid,
                "audio": f"{uid}.wav",
                "text": utterance["text"],
                "speaker": utterance["speaker"],
                "condition": name,
                "noiseSource": "synthetic",
                "noise": {
                    "kind": kind,
                    "snrDb": snr,
                    "seed": seed,
                    "babbleSources": [utterances[j]["id"] for j in sources] if sources else None,
                },
                "keyTerms": utterance.get("keyTerms", []),
            })
    validate_utterances(entries)
    _write_json(target, {"schema": SCHEMA_MANIFEST, "derivedFrom": digest, "seed": seed, "utterances": entries})
    return target


# ---------------------------------------------------------------- engine adapters
# Each adapter has id, mode ("offline" or "streaming"), config, load() -> ms and
# transcribe(path) -> dict with text and either decodeMs (offline) or residualMs and
# partials (streaming). Adapters refuse directories that are not provisioned locally.

def _elapsed_ms(started):
    return (time.perf_counter() - started) * 1000.0


def _offline_hf_env():
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"


def _require_dir(path, what):
    if path is None or not Path(path).is_dir():
        raise FileNotFoundError(
            f"{what} directory {path!s} is not provisioned locally; this tool never downloads models")
    return Path(path)


class ParakeetUltraInt8:
    """Installed Avatar Parakeet Ultra INT8 through the in-repo hermes_voice_stt adapter."""

    id = "parakeet-ultra-int8"
    mode = "offline"

    def __init__(self, stt_dir):
        self.module_path = _require_dir(stt_dir, "Desktop STT source") / "hermes_voice_stt.py"
        if not self.module_path.is_file():
            raise FileNotFoundError(f"{self.module_path.name} is missing from the STT source directory")
        self.engine = None
        self.config = {}

    def load(self):
        if not os.environ.get("ASSISTANT_SPEECH_MODELS_ROOT"):
            raise RuntimeError("ASSISTANT_SPEECH_MODELS_ROOT must point at the installed speech-models directory")
        started = time.perf_counter()
        spec = importlib.util.spec_from_file_location("hermes_voice_stt", self.module_path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.engine = module.ParakeetEngine()
        self.engine.warm()
        self.config = {"source": self.module_path.name, "model": module.PARAKEET_MODEL_ID,
                       "decoding": "offline, complete file"}
        return _elapsed_ms(started)

    def transcribe(self, path):
        started = time.perf_counter()
        text = self.engine.transcribe_file(str(path))
        return {"text": text, "decodeMs": _elapsed_ms(started)}


class NemotronStreaming:
    """Nemotron 3.5 ASR Streaming 0.6B through Transformers (AutoModelForRNNT + AutoProcessor).

    Follows the streaming example on the model card: first chunk, then fixed-size chunks
    that reuse the encoder cache, with TextIteratorStreamer for partial text. The card's
    loop drops a tail shorter than one chunk, so this adapter pads one chunk of silence to
    keep the final words. That padding is part of the measured residual.
    """

    id = "nemotron-3.5-asr-streaming"
    mode = "streaming"

    def __init__(self, model_dir, *, device="cpu", lookahead_tokens=6, language="en-US"):
        self.model_dir = _require_dir(model_dir, "Nemotron 3.5 ASR")
        self.device = device
        self.lookahead_tokens = lookahead_tokens
        self.language = language
        self.model = self.processor = None
        self.config = {}

    def load(self):
        _offline_hf_env()
        started = time.perf_counter()
        from transformers import AutoModelForRNNT, AutoProcessor
        self.processor = AutoProcessor.from_pretrained(str(self.model_dir), local_files_only=True)
        self.model = AutoModelForRNNT.from_pretrained(str(self.model_dir), local_files_only=True).to(self.device)
        self.model.eval()
        self.processor.set_num_lookahead_tokens(self.lookahead_tokens)
        self.config = {
            "model": self.model_dir.name,
            "device": self.device,
            "language": self.language,
            "lookaheadTokens": self.lookahead_tokens,
            "streamingLatencyMs": getattr(self.processor, "streaming_latency_ms", None),
        }
        return _elapsed_ms(started)

    def transcribe(self, path):
        import numpy as np
        import torch
        from transformers import TextIteratorStreamer

        proc = self.processor
        rate = proc.feature_extractor.sampling_rate
        if rate != SAMPLE_RATE:
            raise ValueError(f"Nemotron expects {SAMPLE_RATE} Hz input, processor reports {rate}")
        hop, n_fft = proc.feature_extractor.hop_length, proc.feature_extractor.n_fft
        chunk = proc.num_samples_per_audio_chunk
        audio = np.asarray(read_wav(path), dtype=np.float32) / 32768.0
        audio = np.concatenate([audio, np.zeros(chunk + n_fft, dtype=np.float32)])
        first = proc(audio[:proc.num_samples_first_audio_chunk], sampling_rate=rate, is_streaming=True,
                     is_first_audio_chunk=True, language=self.language, return_tensors="pt")
        first = first.to(self.model.device, dtype=self.model.dtype)
        state = {}

        def chunks():
            state["lastFedAt"] = time.perf_counter()
            yield first.input_features[:, :proc.num_mel_frames_first_audio_chunk, :]
            mel_frame = proc.num_mel_frames_first_audio_chunk
            start = mel_frame * hop - n_fft // 2
            while (end := start + chunk) < len(audio):
                inputs = proc(audio[start:end], sampling_rate=rate, is_streaming=True,
                              is_first_audio_chunk=False, language=self.language, return_tensors="pt")
                inputs = inputs.to(self.model.device, dtype=self.model.dtype)
                state["lastFedAt"] = time.perf_counter()
                yield inputs.input_features
                mel_frame += proc.num_mel_frames_per_audio_chunk
                start = mel_frame * hop - n_fft // 2

        streamer = TextIteratorStreamer(proc.tokenizer, skip_special_tokens=True, timeout=120)
        errors = []

        def run():
            try:
                with torch.inference_mode():
                    self.model.generate(**{**first, "input_features": chunks(), "streamer": streamer})
            except BaseException as exc:  # surfaced to the caller after join
                errors.append(exc)
                streamer.end()

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        raw, partials = "", []
        for piece in streamer:
            raw += piece
            partials.append(strip_language_tags(raw))
        thread.join()
        finished = time.perf_counter()
        if errors:
            raise errors[0]
        if "lastFedAt" not in state:
            raise RuntimeError("no audio chunk reached the model")
        return {"text": strip_language_tags(raw), "residualMs": (finished - state["lastFedAt"]) * 1000.0,
                "partials": partials}


class QwenTransformersOffline:
    """Qwen3-ASR through qwen-asr's transformers backend. Offline: one complete file per call."""

    id = "qwen3-asr-transformers"
    mode = "offline"

    def __init__(self, model_dir, *, language="English", device_map="cpu", dtype="float32", max_new_tokens=256):
        self.model_dir = _require_dir(model_dir, "Qwen3-ASR")
        self.language = language
        self.device_map = device_map
        self.dtype = dtype
        self.max_new_tokens = max_new_tokens
        self.model = None
        self.config = {}

    def load(self):
        _offline_hf_env()
        started = time.perf_counter()
        import torch
        from qwen_asr import Qwen3ASRModel
        self.model = Qwen3ASRModel.from_pretrained(
            str(self.model_dir), dtype=getattr(torch, self.dtype), device_map=self.device_map,
            max_inference_batch_size=1, max_new_tokens=self.max_new_tokens)
        self.config = {"model": self.model_dir.name, "backend": "transformers", "language": self.language,
                       "device": self.device_map, "dtype": self.dtype}
        return _elapsed_ms(started)

    def transcribe(self, path):
        import numpy as np
        audio = np.asarray(read_wav(path), dtype=np.float32) / 32768.0
        started = time.perf_counter()
        results = self.model.transcribe(audio=(audio, SAMPLE_RATE), language=self.language)
        return {"text": results[0].text, "decodeMs": _elapsed_ms(started), "detectedLanguage": results[0].language}


class QwenVllmStreaming:
    """Qwen3-ASR streaming through the vLLM backend, following the qwen-asr streaming example.

    The card documents streaming as vLLM-only. It is not run on this Windows host unless
    vLLM installs and loads there.
    """

    id = "qwen3-asr-vllm-streaming"
    mode = "streaming"

    def __init__(self, model_dir, *, step_ms=320, gpu_memory_utilization=0.8, max_new_tokens=32):
        self.model_dir = _require_dir(model_dir, "Qwen3-ASR")
        if step_ms <= 0:
            raise ValueError("--stream-step-ms must be positive")
        self.step_ms = step_ms
        self.gpu_memory_utilization = gpu_memory_utilization
        self.max_new_tokens = max_new_tokens
        self.model = None
        self.config = {}

    def load(self):
        _offline_hf_env()
        started = time.perf_counter()
        from qwen_asr import Qwen3ASRModel
        self.model = Qwen3ASRModel.LLM(model=str(self.model_dir),
                                       gpu_memory_utilization=self.gpu_memory_utilization,
                                       max_new_tokens=self.max_new_tokens)
        self.config = {"model": self.model_dir.name, "backend": "vllm", "stepMs": self.step_ms,
                       "unfixedChunkNum": 2, "unfixedTokenNum": 5, "chunkSizeSec": 2.0,
                       "maxNewTokens": self.max_new_tokens}
        return _elapsed_ms(started)

    def transcribe(self, path):
        import numpy as np
        audio = np.asarray(read_wav(path), dtype=np.float32) / 32768.0
        step = int(round(self.step_ms / 1000.0 * SAMPLE_RATE))
        state = self.model.init_streaming_state(unfixed_chunk_num=2, unfixed_token_num=5, chunk_size_sec=2.0)
        partials = []
        last_fed_at = None
        for start in range(0, len(audio), step):
            last_fed_at = time.perf_counter()
            self.model.streaming_transcribe(audio[start:start + step], state)
            partials.append(state.text)
        if last_fed_at is None:
            raise RuntimeError("no audio segment was fed")
        self.model.finish_streaming_transcribe(state)
        return {"text": state.text, "residualMs": _elapsed_ms(last_fed_at), "partials": partials,
                "detectedLanguage": state.language}


ENGINE_IDS = ("parakeet-ultra-int8", "nemotron-3.5-asr-streaming", "qwen3-asr-transformers", "qwen3-asr-vllm-streaming")


def build_engine(engine_id, args):
    if engine_id == "parakeet-ultra-int8":
        return ParakeetUltraInt8(args.stt_dir)
    if engine_id == "nemotron-3.5-asr-streaming":
        return NemotronStreaming(args.nemotron_dir, device=args.device, lookahead_tokens=args.lookahead_tokens)
    if engine_id == "qwen3-asr-transformers":
        return QwenTransformersOffline(args.qwen_dir, device_map=args.device)
    if engine_id == "qwen3-asr-vllm-streaming":
        return QwenVllmStreaming(args.qwen_dir, step_ms=args.stream_step_ms)
    raise ValueError(f"unknown engine {engine_id!r}")


# ---------------------------------------------------------------- scoring and gate

def score_row(utterance, output, mode, include_transcripts):
    reference = utterance["text"]
    text = strip_language_tags(output["text"])
    ref_words, hyp_words = normalize_words(reference), normalize_words(text)
    terms = [t for t in (normalize_words(term) for term in utterance.get("keyTerms", [])) if t]
    row = {
        "id": utterance["id"],
        "condition": utterance["condition"],
        "noiseSource": utterance["noiseSource"],
        "silence": reference.strip() == "",
        "refWords": len(ref_words),
        "hypWords": len(hyp_words),
        "errors": word_errors(ref_words, hyp_words),
        "keyTermsTotal": len(terms),
        "keyTermsFound": sum(1 for term in terms if contains_phrase(hyp_words, term)),
    }
    if mode == "offline":
        row["offlineDecodeMs"] = round(output["decodeMs"], 1)
    else:
        row["streamingResidualMs"] = round(output["residualMs"], 1)
        row["partialStability"] = partial_stability(output["partials"], text)
    if include_transcripts:
        row["reference"], row["hypothesis"] = reference, text
    return row


def summarize_by_condition(rows, mode):
    grouped = {}
    for row in rows:
        grouped.setdefault(row["condition"], []).append(row)
    summary = {}
    for condition, group in grouped.items():
        ref_words = sum(r["refWords"] for r in group)
        errors = sum(r["errors"] for r in group)
        silent = [r for r in group if r["silence"]]
        key_total = sum(r["keyTermsTotal"] for r in group)
        key_found = sum(r["keyTermsFound"] for r in group)
        entry = {
            "noiseSource": group[0]["noiseSource"],
            "utterances": len(group),
            "refWords": ref_words,
            "errors": errors,
            "wer": ratio_pct(errors, ref_words),
            "silenceUtterances": len(silent),
            "silenceHypWords": sum(r["hypWords"] for r in silent),
            "keyTermsTotal": key_total,
            "keyTermRecall": round(key_found / key_total, 4) if key_total else None,
        }
        if mode == "offline":
            entry["offlineDecodeMs"] = timing_summary([r["offlineDecodeMs"] for r in group])
        else:
            entry["streamingResidualMs"] = timing_summary([r["streamingResidualMs"] for r in group])
            entry["partialStability"] = pool_stability([r["partialStability"] for r in group])
        summary[condition] = entry
    return summary


def evaluate(manifest_path, engines, *, include_transcripts=False, baseline_id=None, thresholds=None):
    manifest, root, digest = load_manifest(manifest_path)
    utterances = manifest["utterances"]
    report = {
        "schema": SCHEMA_REPORT,
        "manifest": {
            "sha256": digest,
            "utterances": len(utterances),
            "conditions": validate_utterances(utterances),
        },
        "environment": {"python": platform.python_version(), "platform": platform.platform()},
        "engines": {},
    }
    for engine in engines:
        load_ms = engine.load()
        engine.transcribe(root / utterances[0]["audio"])  # warm-up, not recorded
        rows = [score_row(u, engine.transcribe(root / u["audio"]), engine.mode, include_transcripts)
                for u in utterances]
        report["engines"][engine.id] = {
            "mode": engine.mode,
            "config": engine.config,
            "loadMs": round(load_ms, 1),
            "conditions": summarize_by_condition(rows, engine.mode),
            "utterances": rows,
        }
    if baseline_id is not None:
        if baseline_id not in report["engines"]:
            raise ValueError(f"baseline {baseline_id!r} was not run")
        limits = dict(DEFAULT_THRESHOLDS, **(thresholds or {}))
        report["gates"] = [gate_candidate(report, baseline_id, cid, limits)
                           for cid in report["engines"] if cid != baseline_id]
    return report


def merge_reports(reports, *, baseline_id=None, thresholds=None):
    """Combine reports that scored the same manifest. Engines keep the run they came from.

    Lets engines that need incompatible Python environments be scored separately and
    then gated together against one baseline. Refuses reports with a different manifest
    hash, condition set or noise sources, and duplicate engine IDs.
    """
    if not reports:
        raise ValueError("merge needs at least one report")
    first = reports[0][1]
    merged = {
        "schema": SCHEMA_REPORT,
        "manifest": first["manifest"],
        "environments": {},
        "engines": {},
    }
    for label, report in reports:
        if report["schema"] != SCHEMA_REPORT:
            raise ValueError(f"{label}: unexpected schema {report['schema']!r}")
        if report["manifest"] != first["manifest"]:
            raise ValueError(f"{label}: manifest differs from {reports[0][0]}; scores are not comparable")
        merged["environments"][label] = report["environment"]
        for engine_id, engine in report["engines"].items():
            if engine_id in merged["engines"]:
                raise ValueError(f"engine {engine_id!r} appears in more than one report")
            merged["engines"][engine_id] = dict(engine, run=label)
    if baseline_id is not None:
        if baseline_id not in merged["engines"]:
            raise ValueError(f"baseline {baseline_id!r} is not in the merged reports")
        limits = dict(DEFAULT_THRESHOLDS, **(thresholds or {}))
        merged["gates"] = [gate_candidate(merged, baseline_id, cid, limits)
                           for cid in merged["engines"] if cid != baseline_id]
    return merged


def pooled_wer(conditions, source):
    # Zero-reference conditions (silence) are excluded: their hallucinated words are gated
    # separately by silenceHallucinationsNoIncrease, so they must not inflate WER.
    selected = [c for c in conditions.values() if c["noiseSource"] == source and c["refWords"] > 0]
    ref_words = sum(c["refWords"] for c in selected)
    errors = sum(c["errors"] for c in selected)
    return {"refWords": ref_words, "errors": errors, "wer": ratio_pct(errors, ref_words)}


def gate_candidate(report, baseline_id, candidate_id, thresholds):
    """Plan step 6 gate: keep the baseline unless a candidate passes every criterion here.

    Partial stability and key-term recall are reported as information, not gated, because
    the plan sets no threshold for them.
    """
    base = report["engines"][baseline_id]
    cand = report["engines"][candidate_id]
    base_clean, cand_clean = pooled_wer(base["conditions"], "none"), pooled_wer(cand["conditions"], "none")
    base_real, cand_real = pooled_wer(base["conditions"], "real"), pooled_wer(cand["conditions"], "real")
    base_syn, cand_syn = pooled_wer(base["conditions"], "synthetic"), pooled_wer(cand["conditions"], "synthetic")
    clean_ok = base_clean["refWords"] > 0 and cand_clean["refWords"] > 0
    real_ok = base_real["refWords"] > 0 and cand_real["refWords"] > 0
    residuals = [c["streamingResidualMs"]["p95Ms"] for c in cand["conditions"].values()
                 if cand["mode"] == "streaming" and c["streamingResidualMs"]["p95Ms"] is not None]
    criteria = {
        "realNoiseCoverage": real_ok,
        "cleanCoverage": clean_ok,
        "cleanNoRegression": clean_ok and cand_clean["wer"] - base_clean["wer"] <= thresholds["maxCleanRegressionPp"],
        "realNoisyImprovement": real_ok and base_real["wer"] - cand_real["wer"] >= thresholds["minNoisyImprovementPp"],
        "silenceHallucinationsNoIncrease":
            sum(c["silenceHypWords"] for c in cand["conditions"].values())
            <= sum(c["silenceHypWords"] for c in base["conditions"].values()),
        "streamingResidualWithinBudget": bool(residuals) and max(residuals) <= thresholds["residualBudgetMs"],
    }
    unmet = [name for name, ok in criteria.items() if not ok]
    limitations = [
        "Synthetic noise is an approximation. It is not evidence for phone, car, cafe, TV or echo audio.",
        "Single run per engine. No repeated trials, speaker-independent split or confidence interval.",
        "Partial stability and key-term recall are reported, not gated.",
    ]
    if cand["mode"] == "offline":
        limitations.append("Offline candidate: no streaming residual was measured, so the timing criterion is unmet.")
    if not real_ok:
        limitations.append("No real noisy recordings in this run, so the gate cannot pass.")
    return {
        "baseline": baseline_id,
        "candidate": candidate_id,
        "thresholds": thresholds,
        "criteria": criteria,
        "unmet": unmet,
        "meetsPlanGates": not unmet,
        "informational": {
            "cleanWerDeltaPp": None if not clean_ok else round(cand_clean["wer"] - base_clean["wer"], 2),
            "realWerDeltaPp": None if not real_ok else round(cand_real["wer"] - base_real["wer"], 2),
            "syntheticWerDeltaPp": None if not (base_syn["refWords"] and cand_syn["refWords"])
            else round(cand_syn["wer"] - base_syn["wer"], 2),
            "candidateMaxResidualP95Ms": max(residuals) if residuals else None,
        },
        "limitations": limitations,
    }


# ---------------------------------------------------------------- command line

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    syn = sub.add_parser("synthesize", help="write labelled synthetic noisy variants of clean clips")
    syn.add_argument("--clean", required=True, type=Path, help="manifest of clean clips (noiseSource none)")
    syn.add_argument("--out-dir", required=True, type=Path, help="new or empty output directory")
    syn.add_argument("--seed", type=int, default=1234)
    syn.add_argument("--conditions", default=DEFAULT_CONDITIONS, help="comma list, e.g. fan10,fan5,babble10")

    run = sub.add_parser("run", help="transcribe a manifest with each engine and write a JSON report")
    run.add_argument("--manifest", required=True, type=Path)
    run.add_argument("--engine", action="append", required=True, choices=ENGINE_IDS)
    run.add_argument("--baseline", choices=ENGINE_IDS, help="engine the others are gated against")
    run.add_argument("--out", required=True, type=Path)
    run.add_argument("--overwrite", action="store_true")
    run.add_argument("--include-transcripts", action="store_true",
                     help="write reference and hypothesis text into the report (off by default)")
    run.add_argument("--stt-dir", type=Path, default=REPO_STT_DIR, help="folder holding hermes_voice_stt.py")
    run.add_argument("--nemotron-dir", type=Path, help="local Nemotron 3.5 ASR model directory")
    run.add_argument("--qwen-dir", type=Path, help="local Qwen3-ASR model directory")
    run.add_argument("--device", default="cpu", help="device for Nemotron, or device_map for Qwen transformers")
    run.add_argument("--lookahead-tokens", type=int, default=6)
    run.add_argument("--stream-step-ms", type=int, default=320)
    _add_threshold_flags(run)

    mrg = sub.add_parser("merge", help="combine reports scored on the same manifest and gate them together")
    mrg.add_argument("--report", action="append", required=True, type=Path)
    mrg.add_argument("--baseline", choices=ENGINE_IDS, help="engine the others are gated against")
    mrg.add_argument("--out", required=True, type=Path)
    mrg.add_argument("--overwrite", action="store_true")
    _add_threshold_flags(mrg)
    args = parser.parse_args(argv)

    if args.command == "merge":
        if args.out.exists() and not args.overwrite:
            parser.error(f"{args.out} exists; pass --overwrite to replace it")
        try:
            loaded = [(path.name, json.loads(path.read_text(encoding="utf-8"))) for path in args.report]
            merged = merge_reports(loaded, baseline_id=args.baseline, thresholds=_thresholds(args))
        except (OSError, ValueError, KeyError) as exc:
            parser.exit(2, f"error: {exc}\n")
        _write_json(args.out, merged)
        _print_gates(merged)
        print(f"wrote {args.out}")
        return 0

    if args.command == "synthesize":
        conditions = [c.strip() for c in args.conditions.split(",") if c.strip()]
        try:
            target = synthesize(args.clean, args.out_dir, seed=args.seed, conditions=conditions)
        except (FileExistsError, FileNotFoundError, ValueError) as exc:
            parser.exit(2, f"error: {exc}\n")
        print(f"wrote {target}")
        return 0

    if args.baseline and args.baseline not in args.engine:
        parser.error("--baseline must also be listed with --engine")
    if args.out.exists() and not args.overwrite:
        parser.error(f"{args.out} exists; pass --overwrite to replace it")
    try:
        engines = [build_engine(engine_id, args) for engine_id in dict.fromkeys(args.engine)]
        report = evaluate(args.manifest, engines, include_transcripts=args.include_transcripts,
                          baseline_id=args.baseline, thresholds=_thresholds(args))
    except (FileNotFoundError, ImportError, RuntimeError, ValueError) as exc:
        parser.exit(2, f"error: {exc}\n")
    _write_json(args.out, report)
    _print_gates(report)
    print(f"wrote {args.out}")
    return 0


def _add_threshold_flags(subparser):
    subparser.add_argument("--max-clean-regression-pp", type=float, default=DEFAULT_THRESHOLDS["maxCleanRegressionPp"])
    subparser.add_argument("--min-noisy-improvement-pp", type=float, default=DEFAULT_THRESHOLDS["minNoisyImprovementPp"])
    subparser.add_argument("--residual-budget-ms", type=float, default=DEFAULT_THRESHOLDS["residualBudgetMs"])


def _thresholds(args):
    return {
        "maxCleanRegressionPp": args.max_clean_regression_pp,
        "minNoisyImprovementPp": args.min_noisy_improvement_pp,
        "residualBudgetMs": args.residual_budget_ms,
    }


def _print_gates(report):
    for gate in report.get("gates", []):
        if gate["meetsPlanGates"]:
            state = "meets plan gates"
        else:
            state = "not qualified"
        print(f"{gate['candidate']} vs {gate['baseline']}: {state}; unmet: {', '.join(gate['unmet']) or 'none'}")


if __name__ == "__main__":
    raise SystemExit(main())
