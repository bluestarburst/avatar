"""Approval cards offer Hermes' own choices; computer control stays one-use."""
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch


SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")
ADAPTER = Path(__file__).parents[1] / "src-tauri/src"
SID = "approval-choices"


class ApprovalChoices(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SOURCE, "ASSISTANT_TEST_HERMES_SOURCE")
        for path in (SOURCE, str(ADAPTER)):
            if path not in sys.path:
                sys.path.insert(0, path)

    def entry(self, **data):
        from tui_gateway import server
        params = server._approval_request_payload(
            {"request_id": "command-1", "command": "echo hello", "description": "Run a command", **data})
        return {"id": "srq-0123456789ab", "method": "approval", "params": {**params, "session_id": SID}}

    def offered(self, **data):
        import hermes_native_conversation as native
        projected = native.work_permission_projection(self.entry(**data), "a" * 64)
        return [option["optionId"] for option in projected["params"]["options"]]

    def answer(self, choice, **data):
        import hermes_native_conversation as native
        from tui_gateway import server, server_requests
        entry, session, frames = self.entry(**data), {"session_key": SID}, []
        with patch.dict(server._sessions, {SID: session}), \
                patch.object(server, "_open_requests", return_value=[entry]), \
                patch.object(server_requests, "resolve_response", lambda frame: frames.append(frame) or True):
            result = native.decision_control(
                SID, session, {"operation": "answer", "nativeRequestId": entry["id"], "result": {"choice": choice}}, {})
        self.assertEqual(result["status"], "answered")
        return frames[0]["result"]

    def test_the_card_offers_the_choices_hermes_computed(self):
        self.assertEqual(self.offered(), ["allow_once", "allow_session", "allow_always", "deny_once"])
        self.assertEqual(self.offered(allow_permanent=False), ["allow_once", "allow_session", "deny_once"])
        self.assertEqual(self.offered(smart_denied=True), ["allow_once", "deny_once"])

    def test_session_and_always_answers_reach_hermes_unchanged(self):
        for choice in ("once", "session", "always", "deny"):
            self.assertEqual(self.answer(choice), {"choice": choice})

    def test_computer_control_stays_one_use(self):
        self.assertEqual(self.offered(tool_name="computer_use"), ["allow_once", "deny_once"])
        for choice in ("session", "always"):
            with self.assertRaisesRegex(ValueError, "not an offered approval choice"):
                self.answer(choice, tool_name="computer_use")

    def test_an_unoffered_choice_is_refused(self):
        with self.assertRaisesRegex(ValueError, "not an offered approval choice"):
            self.answer("always", allow_permanent=False)


if __name__ == "__main__":
    unittest.main()
