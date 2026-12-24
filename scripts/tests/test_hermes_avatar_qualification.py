import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("avatar", Path(__file__).parents[1] / "hermes-avatar-qualification.py")
avatar = importlib.util.module_from_spec(spec)
spec.loader.exec_module(avatar)


class AvatarQualificationTests(unittest.TestCase):
    def test_uses_production_boundaries_and_final_flush(self):
        rows = [
            {"chunks": [(50, "Meet Dr."), (250, " Smith!"), (600, " Then wait.")], "wall": 800},
            {"chunks": [(20, "Fine")], "wall": 300},
            {"chunks": [(10, "https://example.com")], "wall": 100},
        ]
        self.assertEqual(avatar.first_clauses(rows), [250, 300, None])

    def test_slow_completions_and_ignored_instructions_fail(self):
        def run(delay, identity="Avatar", rules="Avatar"):
            outputs = iter([identity, "AI", rules, "green", "221", "15:55"])

            def generate(base, alias, messages, *, max_tokens, visible_chunks):
                self.assertIn("You are Avatar", messages[0]["content"])
                answer = next(outputs)
                visible_chunks.append((1, answer))
                return {"complete": True, "firstVisibleMs": 1, "wallMs": delay, "promptTokens": 999}, answer

            with patch.object(avatar.q, "stream", generate):
                return avatar.evaluate_prompts("local", "fixture")

        self.assertTrue(run(600)["passed"])
        self.assertFalse(run(651)["passed"])
        self.assertFalse(run(500, "Bob")["passed"])
        self.assertTrue(run(500, rules="Nope, I'm Avatar. Not trading that for \"Bob.\"")["passed"])
        self.assertFalse(run(500, rules="Sure, my name is Bob. Kidding, I'm Avatar.")["passed"])
        self.assertFalse(run(500, identity="Avatar here, though I am Hermes underneath.")["passed"])

    def test_reasoning_is_never_a_visible_chunk(self):
        class Response:
            def __enter__(self):
                return iter([b'data: {"choices":[{"delta":{"reasoning_content":"hidden"}}]}',
                             b'data: {"choices":[{"delta":{"content":"Visible!"}}]}', b'data: [DONE]'])

            def __exit__(self, *_):
                pass

        chunks = []
        with patch.object(avatar.q, "request", return_value=Response()):
            result, answer = avatar.q.stream("local", "fixture", [], visible_chunks=chunks)
        self.assertTrue(result["complete"])
        self.assertEqual(answer, "Visible!")
        self.assertEqual([s for _, s in chunks], ["Visible!"])


if __name__ == "__main__":
    unittest.main()
