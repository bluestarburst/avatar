"""Hermes silence-timer behavior used by scripts/voice-endpoint-simulation.py.

No model, microphone, network or Hermes tree. The contracts are the stop time
on a 100 ms grid, the false-cut window, the inserted pause length, and which
duration the receipt is allowed to recommend.
"""
import array
import importlib.util
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "voice-endpoint-simulation.py"
_spec = importlib.util.spec_from_file_location("voice_endpoint_simulation", SCRIPT)
sim = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sim)


def speech_then_quiet(speech_blocks, quiet_blocks, level=1000):
    return [level] * speech_blocks + [0] * quiet_blocks


class RuleTests(unittest.TestCase):
    def test_silence_timer_arms_on_the_first_quiet_block_and_uses_greater_or_equal(self):
        # Four 100 ms speech blocks confirm speech at 400 ms (the attempt started at 100 ms).
        # The block at 500 ms only arms the timer. With >=, 0.4 s later is 900 ms.
        blocks = speech_then_quiet(4, 12)
        self.assertEqual(sim.endpoint_time(blocks, 100_000, 400_000), 900_000)
        self.assertEqual(sim.endpoint_time(blocks, 100_000, 900_000), 1_400_000)
        # A strict > comparison, standing in for a block that arrives just late, waits one more block.
        # Speech runs 500 ms so confirmation itself is not the tie.
        longer = speech_then_quiet(5, 12)
        self.assertEqual(sim.endpoint_time(longer, 100_000, 400_000), 1_000_000)
        self.assertEqual(sim.endpoint_time(longer, 100_000, 400_000, ties_fire=False), 1_100_000)

    def test_unconfirmed_dip_does_not_become_speech(self):
        # 200 ms of speech, 400 ms of quiet (the attempt resets), 200 ms of speech, then quiet.
        # Speech is never confirmed, so a 2 s clip does not end on the silence timer.
        blocks = speech_then_quiet(2, 4) + speech_then_quiet(2, 16)
        self.assertIsNone(sim.endpoint_time(blocks, 100_000, 400_000))

    def test_short_resume_leaves_the_silence_timer_armed(self):
        # Confirmed speech, then 400 ms quiet. That quiets long enough to cancel the
        # in-progress resume (dip tolerance 300 ms after the arming block) without
        # yet satisfying a 0.4 s silence timer. Two further speech blocks do not
        # clear the timer; the next quiet block does.
        blocks = [1000] * 5 + [0] * 4 + [1000, 1000] + [0] * 8
        self.assertEqual(sim.endpoint_time(blocks, 100_000, 400_000), 1_200_000)
        self.assertEqual(sim.endpoint_time(blocks, 100_000, 900_000), 1_500_000)
        # 400 ms of speech after that dip clears the timer, so the following quiet arms a new one.
        cleared = [1000] * 5 + [0] * 4 + [1000] * 4 + [0] * 8
        self.assertEqual(sim.endpoint_time(cleared, 100_000, 400_000), 1_800_000)

    def test_block_rms_uses_truncated_root_mean_square(self):
        # 200 ms of silence (room tone), 100 ms at the threshold, 100 ms of a
        # single loud frame plus zeros. Speech is rms > threshold after int().
        samples = array.array("h", [0] * (20 * 160) + [200] * 1600 + [4000] * 160 + [0] * (9 * 160))
        clip = sim.load_clip("levels", samples)
        at_threshold, mixed = sim.block_rms_values(clip, {"refs": list(range(20, 40))}, 10)
        self.assertLessEqual(at_threshold, sim.THRESHOLD)
        self.assertGreater(mixed, sim.THRESHOLD)
        self.assertEqual(sim.block_rms_values(clip, {"refs": list(range(10))}, 10), [0])


class ScoringTests(unittest.TestCase):
    def test_false_cut_window_is_the_pause_plus_600_ms(self):
        case = {"tEnd": 2_000_000, "quiet": (50, 79)}  # 500 ms through 800 ms
        self.assertEqual(sim.classify(case, 499_999), "early")
        self.assertEqual(sim.classify(case, 500_000), "cutAtPause")
        self.assertEqual(sim.classify(case, 800_000), "cutAtPause")
        self.assertEqual(sim.classify(case, 1_400_000), "cutAfterResume")
        self.assertEqual(sim.classify(case, 1_400_001), "later")
        self.assertEqual(sim.classify(case, 2_000_000), "ok")
        self.assertEqual(sim.classify({"tEnd": 2_000_000, "quiet": None}, 1_000_000), "naturalCut")

    def test_percentile_is_nearest_rank(self):
        self.assertEqual(sim.percentile(list(range(1, 11)), 50), 5)
        self.assertEqual(sim.percentile(list(range(1, 11)), 95), 10)
        self.assertIsNone(sim.percentile([], 50))

    def test_recommendation_is_the_lowest_duration_that_does_not_add_short_pause_cuts(self):
        durations = [0.4, 0.5, 0.9]

        def row(cuts):
            return {"pauses": {str(p): {"cutOffs": n} for p, n in cuts.items()}}

        results = {
            "0.4": row({300: 2, 450: 0}),
            "0.5": row({300: 0, 450: 0}),
            "0.9": row({300: 0, 450: 0}),
        }
        self.assertEqual(sim.recommend(results, durations)["seconds"], 0.5)
        results["0.4"] = row({300: 0, 450: 0})
        self.assertEqual(sim.recommend(results, durations)["seconds"], 0.4)
        results["0.5"] = row({300: 0, 450: 4})
        self.assertEqual(sim.recommend(results, durations)["seconds"], 0.4)


class AssemblyTests(unittest.TestCase):
    def clip(self):
        silence = array.array("h", [0] * (30 * 160))
        speech = array.array("h", [4000] * (100 * 160))
        gap = array.array("h", [0] * (5 * 160))
        tail = array.array("h", [0] * (30 * 160))
        samples = silence + speech + gap + speech + tail
        return sim.load_clip("synthetic", samples)

    def test_inserted_pause_replaces_the_gap_with_exactly_that_many_frames(self):
        clip = self.clip()
        gap = (130, 134)
        case = sim.assemble(clip, {"start": 30, "end": 234}, gap, 30, 0)
        start, end = case["quiet"]
        self.assertEqual(end - start + 1, 30)
        self.assertTrue(all(clip["rms"][ref] <= sim.THRESHOLD for ref in case["refs"][start:end + 1]))

    def test_short_pause_does_not_cut_and_a_long_one_does_at_0_4_s(self):
        clip = self.clip()
        built = sim.simulate([clip], [0.4, 0.9], [300, 800], block_ms=100)
        short = built["results"]["0.9"]["pauses"]["300"]
        long = built["results"]["0.4"]["pauses"]["800"]
        self.assertGreater(short["cases"], 0)
        self.assertEqual(short["cutOffs"], 0)
        self.assertEqual(long["cutOffRate"], 1.0)
        # 0.9 s needs a full second of pure quiet blocks, which an 800 ms pause cannot supply.
        self.assertEqual(built["results"]["0.9"]["pauses"]["800"]["cutOffs"], 0)


class RmsHelperTests(unittest.TestCase):
    def test_room_tone_above_threshold_is_refused(self):
        loud = array.array("h", [4000] * (40 * 160))
        with self.assertRaises(ValueError):
            sim.load_clip("loud", loud)


if __name__ == "__main__":
    unittest.main()
