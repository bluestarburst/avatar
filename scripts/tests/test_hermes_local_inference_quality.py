import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('quality', Path(__file__).parents[1] / 'hermes-local-inference-quality.py')
quality = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quality)


class ScoringTests(unittest.TestCase):
    def test_exact_and_json(self):
        self.assertTrue(quality.score_exact(' 221\n', '221'))
        self.assertFalse(quality.score_exact('221 or 222', '221'))
        self.assertTrue(quality.score_json('{"count":3,"name":"pear"}', {'name': 'pear', 'count': 3}))
        self.assertFalse(quality.score_json('{"count":4}', {'count': 3}))
        self.assertFalse(quality.score_json('not json', {}))

    def test_percentile_interpolation_and_missing_values(self):
        self.assertEqual(quality.percentile([10, None, 0, 20], 90), 18)
        self.assertEqual(quality.percentile([7], 99), 7)
        self.assertIsNone(quality.percentile([None], 50))


if __name__ == '__main__':
    unittest.main()
