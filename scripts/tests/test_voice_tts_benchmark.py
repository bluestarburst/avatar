"""Aggregation and decision rules of the Pocket TTS benchmark. No model or audio runtime is loaded."""
import importlib.util
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location(
    "voice_tts_benchmark", Path(__file__).resolve().parents[1] / "voice-tts-benchmark.py")
bench = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bench)


def row(first, wer=0.0, rtf=0.5, error=None):
    return {"id": "x", "text": "t", "first_ms": None if error else first, "rtf": None if error else rtf,
            "wer": None if error else wer, "error": error}


def record(label, firsts, wers, failures=0):
    rows = [row(first, wer) for first, wer in zip(firsts, wers)]
    rows += [row(None, error="silent or empty audio") for _ in range(failures)]
    return {"label": label, "package": "pocket-tts", "version": "x", "load_ms": 1.0, "prompt_ms": 1.0,
            "warmup_ms": 1.0, "peak_rss_mb": 1.0, "threads": 8, "prompts": rows}


class WordErrorRate(unittest.TestCase):
    def test_identical_text_scores_zero_after_normalization(self):
        self.assertEqual(bench.word_error_rate("It costs 1,249 dollars.", "it costs one thousand two hundred forty nine dollars"), 0.0)

    def test_one_substitution_in_four_words_is_a_quarter(self):
        self.assertAlmostEqual(bench.word_error_rate("the build passed", "the build failed"), 0.3333, places=4)
        self.assertAlmostEqual(bench.word_error_rate("one two three four", "one two five four"), 0.25)

    def test_deletions_and_insertions_both_count(self):
        self.assertAlmostEqual(bench.word_error_rate("a b c d", "a c d"), 0.25)
        self.assertAlmostEqual(bench.word_error_rate("a b", "a b c"), 0.5)

    def test_empty_reference_is_perfect_only_when_nothing_is_heard(self):
        self.assertEqual(bench.word_error_rate("", ""), 0.0)
        self.assertEqual(bench.word_error_rate("", "hello"), 1.0)


class Percentile(unittest.TestCase):
    def test_nearest_rank_with_twelve_prompts_is_the_slowest_prompt(self):
        values = list(range(1, 13))
        self.assertEqual(bench.nearest_rank(values, 0.95), 12)
        self.assertEqual(bench.nearest_rank(values, 0.5), 6)

    def test_nearest_rank_with_twenty_samples_drops_the_top_one(self):
        self.assertEqual(bench.nearest_rank(list(range(1, 21)), 0.95), 19)

    def test_empty_samples_are_refused(self):
        with self.assertRaises(ValueError):
            bench.nearest_rank([], 0.95)


class SummarizeEngine(unittest.TestCase):
    def test_failed_prompts_are_counted_and_excluded_from_latency_and_wer(self):
        summary = bench.summarize_engine(record("english", [100, 200, 300], [0.0, 0.1, 0.2], failures=2))
        self.assertEqual(summary["prompts_ok"], 3)
        self.assertEqual(summary["prompts_failed"], 2)
        self.assertEqual(summary["first_ms_p95"], 300)
        self.assertAlmostEqual(summary["first_ms_mean"], 200)
        self.assertAlmostEqual(summary["wer_mean"], 0.1)
        self.assertEqual(summary["wer_scored"], 3)

    def test_unscored_rows_do_not_pull_wer_toward_zero(self):
        rows = record("english", [100, 200], [0.4, 0.6])
        rows["prompts"][1]["wer"] = None
        summary = bench.summarize_engine(rows)
        self.assertAlmostEqual(summary["wer_mean"], 0.4)
        self.assertEqual(summary["wer_scored"], 1)


class Decision(unittest.TestCase):
    def summary(self, p95, wer, failed=0):
        return {"first_ms_p95": p95, "wer_mean": wer, "prompts_failed": failed}

    def test_recommends_only_when_latency_is_at_least_twenty_percent_lower_and_wer_is_within_two_points(self):
        decision = bench.decide(self.summary(800, 0.12), self.summary(1000, 0.10))
        self.assertTrue(decision["recommend"])
        self.assertTrue(decision["latency_ok"] and decision["wer_ok"])

    def test_exactly_eighty_percent_passes_and_just_above_fails(self):
        self.assertTrue(bench.decide(self.summary(800, 0.1), self.summary(1000, 0.1))["latency_ok"])
        self.assertFalse(bench.decide(self.summary(801, 0.1), self.summary(1000, 0.1))["latency_ok"])

    def test_small_latency_gain_is_not_clearly_below(self):
        decision = bench.decide(self.summary(900, 0.1), self.summary(1000, 0.1))
        self.assertFalse(decision["recommend"])
        self.assertIn("needs <= 0.8", decision["reasons"][0])

    def test_wer_regression_beyond_two_points_fails_even_when_faster(self):
        decision = bench.decide(self.summary(500, 0.131), self.summary(1000, 0.10))
        self.assertFalse(decision["recommend"])
        self.assertFalse(decision["wer_ok"])

    def test_wer_regression_of_exactly_two_points_is_allowed(self):
        self.assertTrue(bench.decide(self.summary(500, 0.12), self.summary(1000, 0.10))["wer_ok"])

    def test_any_failed_prompt_blocks_a_recommendation(self):
        decision = bench.decide(self.summary(500, 0.1, failed=1), self.summary(1000, 0.1))
        self.assertFalse(decision["recommend"])

    def test_missing_samples_never_recommend(self):
        decision = bench.decide({"first_ms_p95": None, "wer_mean": 0.1, "prompts_failed": 0},
                                self.summary(1000, 0.1))
        self.assertFalse(decision["recommend"])


class NumberWords(unittest.TestCase):
    def test_spells_the_numbers_the_prompts_use(self):
        self.assertEqual(bench.number_words(50), "fifty")
        self.assertEqual(bench.number_words(45), "forty five")
        self.assertEqual(bench.number_words(1249), "one thousand two hundred forty nine")
        self.assertEqual(bench.number_words(100), "one hundred")


if __name__ == "__main__":
    unittest.main()
