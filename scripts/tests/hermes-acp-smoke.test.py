import importlib.util
from pathlib import Path
import tempfile
import sys
sys.dont_write_bytecode = True
import unittest
from urllib.request import urlopen

spec = importlib.util.spec_from_file_location("smoke", Path(__file__).parents[1] / "hermes-acp-smoke.py")
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class FixtureApprovalTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.fixture = Path(self.directory.name) / "proof.txt"
        self.params = {"sessionId": "test-session", "toolCall": {"kind": "edit",
            "rawInput": {"tool": "write_file", "arguments": {"path": str(self.fixture), "content": smoke.MARKER}},
            "content": [{"type": "diff", "path": str(self.fixture), "newText": smoke.MARKER}]}}

    def allowed(self):
        return smoke.approved_fixture(self.params, "test-session", self.fixture)

    def test_exact_fixture_allowed(self):
        self.assertTrue(self.allowed())

    def test_other_session_denied(self):
        self.params["sessionId"] = "other"
        self.assertFalse(self.allowed())

    def test_mismatched_path_denied(self):
        self.params["toolCall"]["rawInput"]["arguments"]["path"] = "/tmp/other.txt"
        self.assertFalse(self.allowed())

    def test_additional_edit_denied(self):
        self.params["toolCall"]["content"].append({"type": "diff", "path": "/tmp/other.txt"})
        self.assertFalse(self.allowed())

    def test_unexpected_content_denied(self):
        self.params["toolCall"]["content"][0]["newText"] = "unexpected"
        self.assertFalse(self.allowed())

    def test_symlink_denied(self):
        self.fixture.symlink_to(Path(self.directory.name) / "other.txt")
        self.assertFalse(self.allowed())


class CodexApprovalTests(unittest.TestCase):
    def setUp(self):
        self.command = "codex exec --sandbox workspace-write 'Read TASK.md'"
        self.params = {"sessionId": "codex-session", "toolCall": {"kind": "execute",
                       "rawInput": {"command": self.command}}}

    def test_exact_command_and_session_accepted(self):
        self.assertTrue(smoke.approved_codex_command(self.params, "codex-session", self.command))

    def test_changed_command_denied(self):
        self.params["toolCall"]["rawInput"]["command"] += " --dangerously-bypass-approvals-and-sandbox"
        self.assertFalse(smoke.approved_codex_command(self.params, "codex-session", self.command))

    def test_wrong_session_denied(self):
        self.assertFalse(smoke.approved_codex_command(self.params, "other-session", self.command))

    def test_other_permission_kind_denied(self):
        self.params["toolCall"]["kind"] = "edit"
        self.assertFalse(smoke.approved_codex_command(self.params, "codex-session", self.command))


class McpEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.call = {"sessionUpdate": "tool_call", "toolCallId": "mcp-call",
                     "title": "mcp__smoke__add", "rawInput": {"a": 19, "b": 23}}
        self.result = {"sessionUpdate": "tool_call_update", "toolCallId": "mcp-call",
                       "status": "completed", "content": [{"text": "unique-receipt"}]}

    def passed(self):
        return smoke.mcp_evidence_passed([self.call, self.result], "unique-receipt")

    def test_correlated_receipt_passes(self):
        self.assertTrue(self.passed())

    def test_failed_tool_denied(self):
        self.result["status"] = "failed"
        self.assertFalse(self.passed())

    def test_unrelated_call_denied(self):
        self.result["toolCallId"] = "other-call"
        self.assertFalse(self.passed())

    def test_wrong_arguments_denied(self):
        self.call["rawInput"] = {"a": 20, "b": 22}
        self.assertFalse(self.passed())

    def test_other_tool_denied(self):
        self.call["title"] = "terminal"
        self.assertFalse(self.passed())

    def test_prose_alone_denied(self):
        self.assertFalse(smoke.mcp_evidence_passed([self.result], "unique-receipt"))


class FabricEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.descriptor = {"stableId": "add_proof", "descriptorDigest": "signed-digest"}
        self.call = {"sessionUpdate": "tool_call", "toolCallId": "fabric-call",
                     "title": "mcp__fabric__fabric_call_tool", "rawInput": {
                         "toolId": "add_proof", "descriptorDigest": "signed-digest",
                         "input": {"a": 19, "b": 23}, "idempotencyKey": "one-call", "deadlineMs": 20000}}
        self.result = {"sessionUpdate": "tool_call_update", "toolCallId": "fabric-call",
                       "status": "completed", "content": [{"text": "execution-receipt"}]}

    def passed(self):
        return smoke.fabric_evidence_passed([self.call, self.result], "execution-receipt", self.descriptor)

    def test_exact_signed_descriptor_and_correlated_execution(self):
        self.assertTrue(self.passed())

    def test_stale_descriptor_does_not_prove_execution(self):
        self.call["rawInput"]["descriptorDigest"] = "stale-digest"
        self.assertFalse(self.passed())

    def test_other_capability_does_not_prove_fixture_execution(self):
        self.call["rawInput"]["toolId"] = "another-tool"
        self.assertFalse(self.passed())

    def test_wrong_provider_arguments_denied(self):
        self.call["rawInput"]["input"] = {"a": 20, "b": 22}
        self.assertFalse(self.passed())

    def test_failed_or_unrelated_result_denied(self):
        self.result["status"] = "failed"
        self.assertFalse(self.passed())
        self.result["status"] = "completed"
        self.result["toolCallId"] = "other-call"
        self.assertFalse(self.passed())

    def test_prose_without_a_call_is_not_execution(self):
        self.assertFalse(smoke.fabric_evidence_passed([self.result], "execution-receipt", self.descriptor))

    def test_unbounded_or_non_idempotent_call_rejected(self):
        self.call["rawInput"]["idempotencyKey"] = " "
        self.assertFalse(self.passed())
        self.call["rawInput"]["idempotencyKey"] = "one-call"
        self.call["rawInput"]["deadlineMs"] = 3600000
        self.assertFalse(self.passed())


class TerminalEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.call = {"sessionUpdate": "tool_call", "toolCallId": "terminal-call",
                     "kind": "execute", "title": "terminal: printf LOCAL_TOOL_OK"}
        self.result = {"sessionUpdate": "tool_call_update", "toolCallId": "terminal-call",
                       "kind": "execute", "status": "completed", "content": [{"type": "content",
                       "content": {"type": "text", "text": "terminal result\n- **output:** LOCAL_TOOL_OK\n- **exit_code:** 0"}}]}

    def passed(self):
        return smoke.terminal_evidence_passed([self.call, self.result])

    def test_actual_hermes_markdown_receipt_passes(self):
        self.assertTrue(self.passed())

    def test_plain_receipt_passes(self):
        self.result["content"] = [{"text": "output: LOCAL_TOOL_OK\nexit_code: 0"}]
        self.assertTrue(self.passed())

    def test_prose_without_terminal_start_denied(self):
        self.assertFalse(smoke.terminal_evidence_passed([self.result]))

    def test_unrelated_receipt_denied(self):
        self.result["toolCallId"] = "other"
        self.assertFalse(self.passed())

    def test_failed_tool_denied(self):
        self.result["status"] = "failed"
        self.assertFalse(self.passed())

    def test_other_tool_denied(self):
        self.call["title"] = "browser_exec: printf LOCAL_TOOL_OK"
        self.assertFalse(self.passed())

    def test_exit_code_ten_and_trailing_text_denied(self):
        for value in ("10", "0possibly"):
            self.result["content"][0]["content"]["text"] = f"output: LOCAL_TOOL_OK\nexit_code: {value}"
            self.assertFalse(self.passed())

    def test_marker_in_command_without_actual_output_denied(self):
        self.result["content"][0]["content"]["text"] = "$ printf LOCAL_TOOL_OK\noutput: other\nexit_code: 0"
        self.assertFalse(self.passed())


class BrowserEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.call = {"sessionUpdate": "tool_call", "toolCallId": "browser-call",
                     "title": "browser_exec: Read page"}
        self.result = {"sessionUpdate": "tool_call_update", "toolCallId": "browser-call",
                       "status": "completed", "content": [{"text": "Actual title\nunique-receipt"}]}

    def passed(self):
        return smoke.browser_evidence_passed([self.call, self.result], "Actual title", "unique-receipt")

    def test_correlated_page_result_passes(self):
        self.assertTrue(self.passed())

    def test_prose_without_browser_call_denied(self):
        self.assertFalse(smoke.browser_evidence_passed([self.result], "Actual title", "unique-receipt"))

    def test_failed_tool_denied(self):
        self.result["status"] = "failed"
        self.assertFalse(self.passed())

    def test_other_tool_denied(self):
        self.call["title"] = "terminal: Read page"
        self.assertFalse(self.passed())

    def test_wrong_call_denied(self):
        self.result["toolCallId"] = "unrelated"
        self.assertFalse(self.passed())

    def test_empty_stdout_denied(self):
        self.result["content"] = [{"text": "exit_code: 0"}]
        self.assertFalse(self.passed())

    def test_missing_title_denied(self):
        self.result["content"] = [{"text": "unique-receipt"}]
        self.assertFalse(self.passed())

    def test_loopback_fixture_returns_fresh_receipt_and_closes(self):
        fixture = smoke.BrowserFixture()
        try:
            self.assertFalse(fixture.requested.is_set())
            with urlopen(fixture.url, timeout=2) as response:
                page = response.read().decode()
            self.assertIn(fixture.title, page)
            self.assertIn(fixture.marker, page)
            self.assertTrue(fixture.requested.is_set())
        finally:
            fixture.close()
        self.assertFalse(fixture.thread.is_alive())
        self.assertEqual(fixture.server.fileno(), -1)


class PatchApprovalTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.fixture = Path(self.directory.name) / "proof.py"
        self.before = "def answer():\n    return 41\n"
        self.after = self.before.replace("return 41", "return 42")
        self.fixture.write_text(self.before)
        self.params = {"sessionId": "session", "toolCall": {"kind": "edit",
            "rawInput": {"tool": "patch", "arguments": {"path": str(self.fixture),
                "old_string": "return 41", "new_string": "return 42"}},
            "content": [{"type": "diff", "path": str(self.fixture), "oldText": self.before, "newText": self.after}]}}

    def allowed(self):
        return smoke.approved_patch(self.params, "session", self.fixture, self.before, self.after)

    def test_exact_patch_allowed(self):
        self.assertTrue(self.allowed())

    def test_same_exact_diff_with_indented_replacement_allowed(self):
        self.params["toolCall"]["rawInput"]["arguments"].update(
            old_string="    return 41", new_string="    return 42")
        self.assertTrue(self.allowed())

    def test_replacement_disagrees_with_approved_diff_denied(self):
        self.params["toolCall"]["rawInput"]["arguments"]["new_string"] = "return 43"
        self.assertFalse(self.allowed())

    def test_other_session_denied(self):
        self.params["sessionId"] = "other"
        self.assertFalse(self.allowed())

    def test_other_path_denied(self):
        self.params["toolCall"]["rawInput"]["arguments"]["path"] = "/tmp/other.py"
        self.assertFalse(self.allowed())

    def test_extra_patch_mode_denied(self):
        self.params["toolCall"]["rawInput"]["arguments"]["patch"] = "extra mutation"
        self.assertFalse(self.allowed())

    def test_replace_all_denied(self):
        self.params["toolCall"]["rawInput"]["arguments"]["replace_all"] = True
        self.assertFalse(self.allowed())

    def test_mismatched_diff_denied(self):
        self.params["toolCall"]["content"][0]["newText"] += "extra mutation"
        self.assertFalse(self.allowed())

    def test_stale_file_denied(self):
        self.fixture.write_text("changed outside approval")
        self.assertFalse(self.allowed())

    def test_multiple_files_denied(self):
        self.params["toolCall"]["content"].append({"type": "diff", "path": "/tmp/other.py"})
        self.assertFalse(self.allowed())


if __name__ == "__main__":
    unittest.main()
