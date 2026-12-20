from pathlib import Path
import runpy
import unittest

score = runpy.run_path(str(Path(__file__).resolve().parents[1] / "voice-turn-report.py"))["score"]


def turn(n, ms=1000, **kwargs):
    return dict(dict(route="phone", phase="warm", turnId=str(n), status="played",
                     sampleRate=16000, speechEndSample=48000, firstMeaningfulSample=48000 + ms * 16), **kwargs)


class ReportTests(unittest.TestCase):
    def test_strict_threshold_and_nearest_rank(self):
        rows = [turn(n, 1500 if n < 95 else 3000) for n in range(100)]
        self.assertTrue(score(rows)["passed"])
        rows[94] = turn(94, 2000)
        self.assertFalse(score(rows)["passed"])
        self.assertEqual(score(rows)["groups"][0]["p95Ms"], 2000)

    def test_fail_closed(self):
        rows = [turn(n) for n in range(100)]
        self.assertFalse(score([])["passed"])
        self.assertFalse(score(rows[:-1])["passed"])
        for status in ("missing", "timeout", "error", "stale", "duplicate"):
            result = score(rows + [turn(101, status=status)])
            self.assertFalse(result["passed"])
            self.assertEqual(result["groups"][0]["attempts"], 101)
        self.assertTrue(score(rows + [turn(101, status="cancelled"), turn(102, 8000, phase="cold")])["passed"])
        self.assertFalse(score(rows + [turn(101, route="second")])["passed"])
        for bad in (turn(1), turn(101, -5), turn(101, sampleRate=0), turn(101, status="queued")):
            with self.assertRaises(ValueError):
                score(rows + [bad])


if __name__ == "__main__":
    unittest.main()
