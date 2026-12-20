"""Deterministic tests for scripts/voice-asr-evaluation.py. No model, network or GPU is used."""
import array
import contextlib
import importlib.util
import io
import json
import math
import os
import random
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "voice-asr-evaluation.py"
_spec = importlib.util.spec_from_file_location("voice_asr_evaluation", SCRIPT)
ev = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ev)


def tone(length, frequency=440.0, amplitude=8000):
    return array.array("h", (int(amplitude * math.sin(2 * math.pi * frequency * i / 16000)) for i in range(length)))


def cond(source, ref, errors, residual=None, silence=0):
    """Minimal condition summary with the fields gate_candidate reads."""
    return {
        "noiseSource": source,
        "refWords": ref,
        "errors": errors,
        "wer": ev.ratio_pct(errors, ref),
        "silenceHypWords": silence,
        "streamingResidualMs": {"count": 1 if residual is not None else 0, "p95Ms": residual},
    }


def fake_report(candidate_mode="streaming", *, clean_errors=5, cafe_errors=18, residual=120, silence=0, real=True):
    """Baseline: 5/100 clean errors, 20/100 real-noise errors. Candidate defaults pass every criterion."""
    conditions = {"clean": cond("none", 100, clean_errors), "fan": cond("synthetic", 100, 15)}
    if real:
        conditions["cafe"] = cond("real", 100, cafe_errors)
    base = {"mode": "offline", "conditions": {"clean": cond("none", 100, 5), "fan": cond("synthetic", 100, 15)}}
    if real:
        base["conditions"]["cafe"] = cond("real", 100, 20)
    candidate = {"mode": candidate_mode, "conditions": conditions}
    if candidate_mode == "streaming":
        candidate["conditions"]["clean"]["streamingResidualMs"] = {"count": 1, "p95Ms": residual}
        candidate["conditions"]["clean"]["silenceHypWords"] = silence
    return {"engines": {"base": base, "cand": candidate}}


class FakeOffline:
    id = "fake-offline"
    mode = "offline"

    def __init__(self, texts):
        self.texts = texts
        self.calls = 0
        self.config = {}

    def load(self):
        return 1.0

    def transcribe(self, path):
        self.calls += 1
        return {"text": self.texts[Path(path).name], "decodeMs": 5.0}


class FakeStreaming(FakeOffline):
    id = "fake-stream"
    mode = "streaming"

    def transcribe(self, path):
        self.calls += 1
        return {"text": self.texts[Path(path).name], "residualMs": 90.0,
                "partials": ["hello", "hello there", "hello there friend"]}


class TextMetricTests(unittest.TestCase):
    def test_word_errors_counts_substitutions_insertions_and_deletions(self):
        ref = ["the", "cat", "sat"]
        self.assertEqual(ev.word_errors(ref, ref), 0)
        self.assertEqual(ev.word_errors(ref, ["a", "cat", "sat"]), 1)
        self.assertEqual(ev.word_errors(ref, []), 3)
        self.assertEqual(ev.word_errors(ref, ["the", "cat", "sat", "down"]), 1)
        self.assertEqual(ev.word_errors([], ["hallucinated", "words"]), 2)

    def test_normalisation_matches_asr_baseline(self):
        self.assertEqual(ev.normalize_words("Don't stop, it's 9:30!"), ["dont", "stop", "its", "9", "30"])
        self.assertEqual(ev.normalize_words("Don’t"), ["dont"])

    def test_language_tags_are_removed_before_scoring(self):
        self.assertEqual(ev.strip_language_tags("Turn it on. <en-US>"), "Turn it on.")
        self.assertEqual(ev.normalize_words(ev.strip_language_tags("Hi there <en-US>")), ["hi", "there"])

    def test_percentile_is_nearest_rank_like_voice_turn_report(self):
        values = list(range(1, 101))
        self.assertEqual(ev.percentile(values, 95), 95)
        self.assertEqual(ev.percentile(values, 50), 50)
        self.assertIsNone(ev.percentile([], 95))
        self.assertEqual(ev.timing_summary([]), {"count": 0, "p50Ms": None, "p95Ms": None, "meanMs": None})

    def test_key_term_phrases_match_contiguous_words_only(self):
        words = ev.normalize_words("Call New York at 9 30")
        self.assertTrue(ev.contains_phrase(words, ["new", "york"]))
        self.assertTrue(ev.contains_phrase(words, ["9", "30"]))
        self.assertFalse(ev.contains_phrase(words, ["york", "new"]))
        self.assertFalse(ev.contains_phrase(words, []))

    def test_partial_stability_counts_revisions_of_emitted_words(self):
        stable = ev.partial_stability(["hello", "hello there", "hello there friend"], "hello there friend")
        self.assertEqual((stable["updates"], stable["transitions"], stable["revisions"]), (3, 2, 0))
        self.assertEqual(stable["meanPrefixOfFinal"], round((1 / 3 + 2 / 3 + 1) / 3, 4))
        revised = ev.partial_stability(["hello word", "hello world"], "hello world")
        self.assertEqual(revised["revisions"], 1)

    def test_partial_stability_ignores_case_and_punctuation(self):
        result = ev.partial_stability(["Hello,", "hello there."], "Hello there.")
        self.assertEqual(result["revisions"], 0)

    def test_pooled_stability_weights_by_transitions(self):
        pooled = ev.pool_stability([
            {"updates": 3, "transitions": 2, "revisions": 1, "meanPrefixOfFinal": 0.5},
            {"updates": 1, "transitions": 0, "revisions": 0, "meanPrefixOfFinal": 1.0},
        ])
        self.assertEqual(pooled["revisionRate"], 0.5)
        self.assertEqual(pooled["meanPrefixOfFinal"], 0.75)


class AudioTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def test_wav_round_trip_is_exact(self):
        samples = tone(1600)
        path = self.root / "a.wav"
        ev.write_wav(path, samples)
        self.assertEqual(ev.read_wav(path), samples)

    def test_wrong_format_is_rejected_not_resampled(self):
        stereo = self.root / "stereo.wav"
        with wave.open(str(stereo), "wb") as out:
            out.setnchannels(2)
            out.setsampwidth(2)
            out.setframerate(16000)
            out.writeframes(bytes(4 * 100))
        low_rate = self.root / "8k.wav"
        with wave.open(str(low_rate), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(8000)
            out.writeframes(bytes(2 * 100))
        for path in (stereo, low_rate):
            with self.assertRaises(ValueError):
                ev.read_wav(path)

    def test_mix_hits_requested_snr(self):
        clean = tone(16000)
        noise = ev.synthetic_fan(16000, random.Random("snr-check"))
        mixed = ev.mix_at_snr(clean, noise, 10)
        residual = [m - c for m, c in zip(mixed, clean)]
        measured = 10 * math.log10(ev._power(clean) / ev._power(residual))
        self.assertAlmostEqual(measured, 10.0, delta=0.05)

    def test_mix_limits_peaks_instead_of_clipping_silently(self):
        clean = array.array("h", [30000] * 4000)
        mixed = ev.mix_at_snr(clean, ev.synthetic_fan(4000, random.Random("peak")), 0)
        self.assertLessEqual(max(abs(v) for v in mixed), 32767)

    def test_fan_noise_is_deterministic_per_key(self):
        first = ev.synthetic_fan(500, random.Random("1234:a:fan10"))
        self.assertEqual(first, ev.synthetic_fan(500, random.Random("1234:a:fan10")))
        self.assertNotEqual(first, ev.synthetic_fan(500, random.Random("1234:a:fan5")))

    def test_mix_rejects_silent_inputs(self):
        with self.assertRaises(ValueError):
            ev.mix_at_snr(array.array("h", [0] * 10), [1.0] * 10, 5)


class ManifestTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def entry(self, uid="u1", **overrides):
        base = {"id": uid, "audio": f"{uid}.wav", "text": "hello there", "speaker": "s1",
                "condition": "clean", "noiseSource": "none", "keyTerms": []}
        base.update(overrides)
        return base

    def test_valid_manifest_returns_condition_sources(self):
        sources = ev.validate_utterances([
            self.entry("a"),
            self.entry("b", condition="cafe", noiseSource="real", noise={"description": "recorded"}),
            self.entry("c", condition="fan10", noiseSource="synthetic", noise={"kind": "fan", "snrDb": 10}),
        ])
        self.assertEqual(sources, {"clean": "none", "cafe": "real", "fan10": "synthetic"})

    def test_invalid_entries_fail_closed(self):
        bad = [
            [self.entry("a"), self.entry("a")],
            [self.entry(audio="/etc/x.wav")],
            [self.entry(audio="C:/x.wav")],
            [self.entry(audio="../x.wav")],
            [self.entry(audio="sub/../../x.wav")],
            [self.entry("../bad")],
            [{k: v for k, v in self.entry().items() if k != "text"}],
            [self.entry(noiseSource="pre-mixed")],
            [self.entry(noiseSource="synthetic")],
            [self.entry(noise={"kind": "fan", "snrDb": 10})],
            [self.entry(condition="x", noiseSource="synthetic", noise={"kind": "fan", "snrDb": 10.5})],
            [self.entry(keyTerms="lights")],
            [self.entry("a", condition="cafe", noiseSource="real"),
             self.entry("b", condition="cafe", noiseSource="synthetic", noise={"kind": "fan", "snrDb": 5})],
        ]
        for utterances in bad:
            with self.subTest(utterances=utterances):
                with self.assertRaises(ValueError):
                    ev.validate_utterances(utterances)

    def test_manifest_file_must_have_audio_on_disk(self):
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps({"schema": ev.SCHEMA_MANIFEST, "utterances": [self.entry("u1")]}), encoding="utf-8")
        with self.assertRaises(FileNotFoundError):
            ev.load_manifest(manifest)

    def test_manifest_schema_is_checked(self):
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps({"schema": "other", "utterances": [self.entry("u1")]}), encoding="utf-8")
        with self.assertRaises(ValueError):
            ev.load_manifest(manifest)

    def test_synthesize_writes_labelled_variants_deterministically_and_never_overwrites(self):
        src = self.root / "src"
        src.mkdir()
        utterances = []
        for i in range(6):
            uid = f"clip{i}"
            ev.write_wav(src / f"{uid}.wav", tone(1600, 200 + 50 * i))
            utterances.append(self.entry(uid, text=f"words {i}", audio=f"{uid}.wav"))
        _write(src / "clean.json", {"schema": ev.SCHEMA_MANIFEST, "utterances": utterances})

        out_a, out_b = self.root / "out-a", self.root / "out-b"
        target = ev.synthesize(src / "clean.json", out_a, seed=7, conditions=["fan10", "babble5"])
        ev.synthesize(src / "clean.json", out_b, seed=7, conditions=["fan10", "babble5"])
        data, _, _ = ev.load_manifest(target)
        synthetic = [u for u in data["utterances"] if u["noiseSource"] == "synthetic"]
        self.assertEqual(len(data["utterances"]), 6 + 12)
        self.assertEqual(len(synthetic), 12)
        for item in synthetic:
            self.assertEqual(item["noise"]["seed"], 7)
            self.assertEqual(item["noise"]["kind"], "fan" if item["condition"] == "fan10" else "babble")
            if item["noise"]["kind"] == "babble":
                sources = item["noise"]["babbleSources"]
                self.assertEqual(len(sources), ev.BABBLE_SOURCES)
                self.assertNotIn(item["id"].rsplit("-", 1)[0], sources)
            else:
                self.assertIsNone(item["noise"]["babbleSources"])
        self.assertEqual((out_a / "clip0-fan10.wav").read_bytes(), (out_b / "clip0-fan10.wav").read_bytes())
        with self.assertRaises(FileExistsError):
            ev.synthesize(src / "clean.json", out_a, seed=7, conditions=["fan10"])

    def test_synthesize_refuses_non_clean_input(self):
        src = self.root / "src"
        src.mkdir()
        ev.write_wav(src / "u1.wav", tone(800))
        _write(src / "in.json", {"schema": ev.SCHEMA_MANIFEST, "utterances": [
            self.entry("u1", noiseSource="synthetic", noise={"kind": "fan", "snrDb": 10})]})
        with self.assertRaises(ValueError):
            ev.synthesize(src / "in.json", self.root / "out", seed=1, conditions=["fan10"])


class GateTests(unittest.TestCase):
    def test_gate_passes_only_when_every_criterion_holds(self):
        report = fake_report()
        gate = ev.gate_candidate(report, "base", "cand", dict(ev.DEFAULT_THRESHOLDS))
        self.assertTrue(gate["meetsPlanGates"], gate["unmet"])
        self.assertEqual(gate["unmet"], [])

    def test_silence_hallucinations_do_not_inflate_clean_wer(self):
        report = fake_report()
        report["engines"]["cand"]["conditions"]["silence"] = dict(cond("none", 0, 6), silenceHypWords=6)
        self.assertEqual(ev.pooled_wer(report["engines"]["cand"]["conditions"], "none")["wer"], 5.0)
        gate = ev.gate_candidate(report, "base", "cand", dict(ev.DEFAULT_THRESHOLDS))
        self.assertTrue(gate["criteria"]["cleanNoRegression"])
        self.assertFalse(gate["criteria"]["silenceHallucinationsNoIncrease"])

    def test_each_criterion_can_fail_alone(self):
        thresholds = dict(ev.DEFAULT_THRESHOLDS)
        cases = {
            "cleanNoRegression": fake_report(clean_errors=6),
            "realNoisyImprovement": fake_report(cafe_errors=20),
            "streamingResidualWithinBudget": fake_report(residual=160),
            "silenceHallucinationsNoIncrease": fake_report(silence=1),
        }
        for name, report in cases.items():
            with self.subTest(criterion=name):
                gate = ev.gate_candidate(report, "base", "cand", thresholds)
                self.assertFalse(gate["meetsPlanGates"])
                self.assertIn(name, gate["unmet"])
                self.assertEqual(gate["unmet"], [name])

    def test_offline_candidate_cannot_meet_the_residual_timing_gate(self):
        gate = ev.gate_candidate(fake_report(candidate_mode="offline"), "base", "cand", dict(ev.DEFAULT_THRESHOLDS))
        self.assertIn("streamingResidualWithinBudget", gate["unmet"])
        self.assertFalse(gate["meetsPlanGates"])

    def test_synthetic_only_runs_never_qualify(self):
        gate = ev.gate_candidate(fake_report(real=False), "base", "cand", dict(ev.DEFAULT_THRESHOLDS))
        self.assertFalse(gate["meetsPlanGates"])
        self.assertIn("realNoiseCoverage", gate["unmet"])
        self.assertTrue(any("No real noisy recordings" in note for note in gate["limitations"]))


class EvaluateTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)
        self.texts = {"u1.wav": "hello there friend", "u2.wav": "turn on the light", "u3.wav": "thank you"}
        for name in self.texts:
            ev.write_wav(self.root / name, tone(800))
        _write(self.root / "manifest.json", {"schema": ev.SCHEMA_MANIFEST, "utterances": [
            {"id": "u1", "audio": "u1.wav", "text": "hello there friend", "speaker": "s1", "condition": "clean",
             "noiseSource": "none", "keyTerms": ["hello there"]},
            {"id": "u2", "audio": "u2.wav", "text": "turn on the lights", "speaker": "s2", "condition": "cafe",
             "noiseSource": "real", "noise": {"description": "recorded cafe"}, "keyTerms": ["lights"]},
            {"id": "u3", "audio": "u3.wav", "text": "", "speaker": "s1", "condition": "silence",
             "noiseSource": "none", "keyTerms": []},
        ]})
        self.manifest = self.root / "manifest.json"

    def tearDown(self):
        self.dir.cleanup()

    def test_offline_and_streaming_timings_are_reported_separately(self):
        offline, streaming = FakeOffline(self.texts), FakeStreaming(self.texts)
        report = ev.evaluate(self.manifest, [offline, streaming], baseline_id="fake-offline")
        off = report["engines"]["fake-offline"]
        stream = report["engines"]["fake-stream"]
        self.assertEqual(off["mode"], "offline")
        self.assertIn("offlineDecodeMs", off["conditions"]["clean"])
        self.assertNotIn("streamingResidualMs", off["conditions"]["clean"])
        self.assertIn("streamingResidualMs", stream["conditions"]["clean"])
        self.assertIn("partialStability", stream["conditions"]["clean"])
        self.assertNotIn("offlineDecodeMs", stream["conditions"]["clean"])
        self.assertEqual(stream["conditions"]["clean"]["partialStability"]["revisions"], 0)

    def test_warm_up_is_not_counted_and_each_utterance_is_scored(self):
        engine = FakeOffline(self.texts)
        report = ev.evaluate(self.manifest, [engine])
        self.assertEqual(engine.calls, 3 + 1)
        self.assertEqual(len(report["engines"]["fake-offline"]["utterances"]), 3)

    def test_wer_key_terms_and_silence_hallucinations(self):
        report = ev.evaluate(self.manifest, [FakeOffline(self.texts)])
        conditions = report["engines"]["fake-offline"]["conditions"]
        self.assertEqual(conditions["clean"]["wer"], 0.0)
        self.assertEqual(conditions["clean"]["keyTermRecall"], 1.0)
        self.assertEqual(conditions["cafe"]["errors"], 1)  # "light" for "lights": one substitution in four words
        self.assertEqual(conditions["cafe"]["keyTermRecall"], 0.0)
        self.assertEqual(conditions["silence"]["silenceUtterances"], 1)
        self.assertEqual(conditions["silence"]["silenceHypWords"], 2)
        self.assertIsNone(conditions["silence"]["wer"])

    def test_transcripts_are_omitted_unless_requested(self):
        default = ev.evaluate(self.manifest, [FakeOffline(self.texts)])
        row = default["engines"]["fake-offline"]["utterances"][0]
        self.assertNotIn("hypothesis", row)
        self.assertNotIn("reference", row)
        included = ev.evaluate(self.manifest, [FakeOffline(self.texts)], include_transcripts=True)
        self.assertEqual(included["engines"]["fake-offline"]["utterances"][0]["hypothesis"], "hello there friend")

    def test_baseline_must_be_part_of_the_run(self):
        with self.assertRaises(ValueError):
            ev.evaluate(self.manifest, [FakeOffline(self.texts)], baseline_id="missing")


class MergeTests(unittest.TestCase):
    def setUp(self):  # same fixture as EvaluateTests, without inheriting its test methods
        EvaluateTests.setUp(self)
        self.texts = {"u1.wav": "hello there friend", "u2.wav": "turn on the light", "u3.wav": "thank you"}

    def tearDown(self):
        EvaluateTests.tearDown(self)

    def test_reports_from_separate_runs_are_gated_together(self):
        first = ev.evaluate(self.manifest, [FakeOffline(self.texts)])
        second = ev.evaluate(self.manifest, [FakeStreaming(self.texts)])
        merged = ev.merge_reports([("a.json", first), ("b.json", second)],
                                  baseline_id="fake-offline")
        self.assertEqual(set(merged["engines"]), {"fake-offline", "fake-stream"})
        self.assertEqual(merged["engines"]["fake-stream"]["run"], "b.json")
        self.assertEqual(set(merged["environments"]), {"a.json", "b.json"})
        self.assertEqual(merged["gates"][0]["candidate"], "fake-stream")
        self.assertFalse(merged["gates"][0]["meetsPlanGates"])  # no real noise in the fixture

    def test_reports_on_different_manifests_are_refused(self):
        report = ev.evaluate(self.manifest, [FakeOffline(self.texts)])
        other = dict(report, manifest=dict(report["manifest"], sha256="0" * 64))
        with self.assertRaises(ValueError):
            ev.merge_reports([("a.json", report), ("b.json", other)])

    def test_duplicate_engines_are_refused(self):
        report = ev.evaluate(self.manifest, [FakeOffline(self.texts)])
        with self.assertRaises(ValueError):
            ev.merge_reports([("a.json", report), ("b.json", report)])


class EngineGuardTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.missing = Path(self.dir.name) / "not-installed"

    def tearDown(self):
        self.dir.cleanup()

    def test_model_adapters_refuse_missing_local_directories(self):
        builders = [
            lambda: ev.NemotronStreaming(self.missing),
            lambda: ev.QwenTransformersOffline(self.missing),
            lambda: ev.QwenVllmStreaming(self.missing),
            lambda: ev.ParakeetUltraInt8(self.missing),
            lambda: ev.build_engine("nemotron-3.5-asr-streaming", _args(nemotron_dir=None)),
            lambda: ev.build_engine("qwen3-asr-transformers", _args(qwen_dir=None)),
        ]
        for build in builders:
            with self.subTest():
                with self.assertRaises(FileNotFoundError):
                    build()

    def test_parakeet_requires_the_stt_adapter_file(self):
        with self.assertRaises(FileNotFoundError):
            ev.ParakeetUltraInt8(self.dir.name)

    def test_parakeet_load_checks_models_root_before_importing(self):
        engine = ev.ParakeetUltraInt8(ev.REPO_STT_DIR)
        with mock.patch.dict(os.environ, clear=False):
            os.environ.pop("ASSISTANT_SPEECH_MODELS_ROOT", None)
            with self.assertRaises(RuntimeError):
                engine.load()

    def test_streaming_step_must_be_positive(self):
        with self.assertRaises(ValueError):
            ev.QwenVllmStreaming(self.dir.name, step_ms=0)

    def test_cli_rejects_unknown_engines_and_bad_baselines(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                ev.main(["run", "--manifest", "m.json", "--engine", "whisper", "--out", "o.json"])
            with self.assertRaises(SystemExit):
                ev.main(["run", "--manifest", "m.json", "--engine", "parakeet-ultra-int8",
                         "--baseline", "qwen3-asr-transformers", "--out", "o.json"])


class AdapterSourceTests(unittest.TestCase):
    def test_repo_parakeet_adapter_is_the_installed_module(self):
        self.assertTrue((ev.REPO_STT_DIR / "hermes_voice_stt.py").is_file())


def _args(**overrides):
    base = dict(stt_dir=ev.REPO_STT_DIR, nemotron_dir=None, qwen_dir=None, device="cpu",
                lookahead_tokens=6, stream_step_ms=320)
    base.update(overrides)
    return type("Args", (), base)


def _write(path, data):
    Path(path).write_text(json.dumps(data, indent=2), encoding="utf-8")


if __name__ == "__main__":
    unittest.main(verbosity=2)
