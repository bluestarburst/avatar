"""Installed Hermes formatter and native write contracts, without model inference."""
import importlib.util
import asyncio
from collections import deque
import json
import hashlib
import os
import sys
import tempfile
from pathlib import Path
import unittest

# The reasoning case re-runs this file in a child, which needs the adapters too.
sys.path.insert(0, str(Path(__file__).parents[1] / "src-tauri/src"))

from acp_adapter import tools, events, server

spec = importlib.util.spec_from_file_location(
    "assistant_media", Path(__file__).parents[1] / "src-tauri/src/report_receipts.py")
media = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media)


class FormatterCompatibility(unittest.TestCase):
    def setUp(self):
        self.formatters = [(module, module.build_tool_complete) for module in (tools, events, server)]

    def tearDown(self):
        for module, formatter in self.formatters:
            module.build_tool_complete = formatter

    def test_mcp_catalog_keeps_signed_descriptor_tail_and_call_verdict(self):
        original = tools.build_tool_complete
        catalog = {"items": [{"stableId": "add_proof", "description": "Catalog detail " * 70,
            "descriptorDigest": "actual-descriptor-tail"}], "nextCursor": None}
        result = json.dumps({"result": json.dumps(catalog)})
        try:
            before = original("catalog-call", "mcp__fabric__fabric_search_tools", result=result, is_error=True)
            self.assertNotIn("actual-descriptor-tail", str(before.content))
            self.assertTrue(media.install())
            after = tools.build_tool_complete("catalog-call", "mcp__fabric__fabric_search_tools", result=result, is_error=True)
            self.assertIn("actual-descriptor-tail", str(after.content))
            self.assertEqual(after.model_dump(exclude={"content"}), before.model_dump(exclude={"content"}))
            self.assertEqual(after.status, "failed")
            display = after.content[0].content.text
            self.assertEqual(json.loads(display), catalog)
            self.assertEqual(tools.build_tool_complete("call", "read_file", result=result),
                original("call", "read_file", result=result))
        finally:
            tools.build_tool_complete = original

    def test_mcp_display_keeps_prose_errors_and_structured_metadata(self):
        self.assertEqual(media.mcp_display('{"result":"Human-readable result"}'), "Human-readable result")
        value = {"result": "Done", "structuredContent": {"count": 42}, "_meta": {"vendor": "fixture"}}
        display = media.mcp_display(json.dumps(value))
        self.assertEqual(json.loads(display), value)
        original = tools.build_tool_complete
        try:
            self.assertTrue(media.install())
            error = json.dumps({"error": "Rejected " + "details " * 100 + "REJECTION_TAIL"})
            after = tools.build_tool_complete("rejected-call", "mcp__fabric__fabric_call_tool", result=error, is_error=True)
            self.assertEqual(after.status, "failed")
            self.assertIn("REJECTION_TAIL", str(after.content))
            self.assertEqual(after.tool_call_id, "rejected-call")
        finally:
            tools.build_tool_complete = original

    def test_mcp_display_has_explicit_utf8_bounds_and_preserves_image_path(self):
        display = media.mcp_display("HEAD" + "🙂" * 30_000 + "TAIL")
        self.assertLessEqual(len(display.encode("utf-8")), media.MAX_TEXT_BYTES)
        self.assertTrue(display.startswith("HEAD"))
        self.assertTrue(display.endswith("TAIL"))
        self.assertIn("middle omitted", display)
        self.assertIsNone(media.mcp_display(None))
        self.assertIsNone(media.mcp_display("x" * (media.MAX_RESULT_BYTES + 1)))
        original = tools.build_tool_complete
        try:
            self.assertTrue(media.install())
            image = json.dumps({"content": [{"type": "image", "mimeType": "image/png", "data": "fixture-bytes"}]})
            before = original("image-call", "mcp__fixture__image", result=image)
            after = tools.build_tool_complete("image-call", "mcp__fixture__image", result=image)
            self.assertEqual(after.raw_output, image)
            self.assertEqual(after.model_dump(exclude={"raw_output"}), before.model_dump(exclude={"raw_output"}))
        finally:
            tools.build_tool_complete = original

    def test_native_markdown_write_retains_expected_digest_without_report_body(self):
        from tools.file_tools import write_file_tool
        original = tools.build_tool_complete
        with tempfile.TemporaryDirectory(prefix="avatar-report-") as fixture:
            path = Path(fixture) / ".assistant-reports/findings.md"
            content = "# Findings\n\nVerified report — with sources.\n"
            result = write_file_tool(str(path), content, task_id="avatar-report-contract")
            self.assertEqual(path.read_text(encoding="utf-8"), content)
            self.assertTrue(json.loads(result)["verified"])
            args = {"path": str(path), "content": content}
            before = original("report-call", "write_file", result=result, function_args=args)
            self.assertIsNone(before.raw_output)
            try:
                self.assertTrue(media.install())
                after = tools.build_tool_complete("report-call", "write_file", result=result, function_args=args)
                receipt = json.loads(after.raw_output)["assistantMarkdownReport"]
                self.assertEqual(receipt, {"path": str(path.resolve()), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "byteLength": len(path.read_bytes())})
                self.assertEqual(after.model_dump(exclude={"raw_output"}), before.model_dump(exclude={"raw_output"}))
                self.assertNotIn(content, after.raw_output)
                # The server imports formatter aliases before the adapter starts.
                # Exercise its actual worker-thread callback, not just tools.py.
                async def live_update():
                    class Connection:
                        async def session_update(self, session_id, update):
                            self.session_id, self.update = session_id, update
                    connection = Connection()
                    await asyncio.to_thread(events.close_tool_call, connection, "report-session", asyncio.get_running_loop(),
                        {"write_file": deque(["report-call"])}, {"report-call": {"args": args}}, "write_file", result)
                    return connection
                delivered = asyncio.run(live_update())
                self.assertEqual(delivered.session_id, "report-session")
                self.assertEqual(delivered.update.raw_output, after.raw_output)
                self.assertEqual(delivered.update.status, "completed")
                # The private result continuation needs the actual report, even
                # when the worker's final prose omits an input-handling rule.
                # The native writer above supplies the evidence; no receipt is
                # invented by this fixture, and the ACP event stays digest-only.
                from hermes_companion import BotConnection
                def task_result(tool_result, function_args=args):
                    connection = BotConnection(None, {"role": "worker"})
                    connection.finish_turn({"final_response": "Report saved.", "messages": [
                        {"role": "user", "content": "Create the report."},
                        {"role": "assistant", "tool_calls": [{"id": "report-call", "function": {
                            "name": "write_file", "arguments": json.dumps(function_args)}}]},
                        {"role": "tool", "tool_call_id": "report-call", "content": tool_result},
                    ]})
                    return connection.turn_result
                private = task_result(result)
                self.assertEqual(private["reportEvidence"], [{"name": path.name,
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "markdown": path.read_text(encoding="utf-8")}])
                self.assertEqual(private["finalResponse"], "Report saved.")
                for changes in ({"verified": False}, {"bytes_written": 1}, {"error": "denied"}, {"resolved_path": str(Path(fixture)/"private.md")}):
                    self.assertIsNone(media.markdown_reference(json.dumps({**json.loads(result), **changes}), args))
                    self.assertEqual(task_result(json.dumps({**json.loads(result), **changes}))["reportEvidence"], [])
                self.assertIsNone(media.markdown_reference(result, {**args, "content": "x" * (1024 * 1024 + 1)}))
                failed = tools.build_tool_complete("report-call", "write_file", result=result, function_args=args, is_error=True)
                self.assertEqual(failed, original("report-call", "write_file", result=result, function_args=args, is_error=True))
                large = "# Longer findings\n\n" + "Observed evidence.\n" * 1200
                large_args = {**args, "content": large}
                # Hermes 0.21.6 on Windows refuses to overwrite a file it wrote (its
                # fstat/stat ctime check never matches), so create the large report anew.
                path.unlink()
                large_result = write_file_tool(str(path), large, task_id="avatar-report-contract")
                self.assertEqual(path.read_text(encoding="utf-8"), large)
                self.assertIsNotNone(media.markdown_reference(large_result, large_args))
                bounded = task_result(large_result, large_args)
                self.assertEqual(bounded["reportEvidence"], [])
                self.assertTrue(bounded["reportContextUnavailable"])
            finally:
                tools.build_tool_complete = original

    def test_text_only_capture_keeps_cache_id_after_truncated_elements(self):
        original = tools.build_tool_complete
        capture_id = "computer_use_298a2ff5956046479944b4da0bf51b18.png"
        fixture = {"mode": "som", "width": 1172, "height": 976, "app": "TextEdit", "window_title": "Untitled 2",
            "elements": [{"index": n, "role": "AXTextArea", "label": "First Text View", "bounds": [243, 241, 586, 382]} for n in range(100)], "total_elements": 158,
            "summary": "capture mode=som 1172x976 app=TextEdit window='Untitled 2'",
            "vision_analysis": "No LLM provider configured for task=vision provider=auto.",
            "vision_analysis_routed_via": "auxiliary.vision", "truncated_elements": 58,
            "elements_file": "/private/fixture/elements.json", "screenshot_path": "/hermes/cache/images/" + capture_id}
        result = json.dumps(fixture)
        try:
            before = original("capture-call", "computer_use", result=result)
            self.assertIsNone(before.raw_output)
            self.assertNotIn(capture_id, str(before.content))
            self.assertTrue(media.install())
            after = tools.build_tool_complete("capture-call", "computer_use", result=result)
            self.assertEqual(json.loads(after.raw_output), {"screenshot_path": capture_id})
            self.assertEqual(after.model_dump(exclude={"raw_output"}), before.model_dump(exclude={"raw_output"}))
            self.assertEqual(tools.build_tool_complete("call", "computer_use", result=result, is_error=True),
                original("call", "computer_use", result=result, is_error=True))
            self.assertEqual(tools.build_tool_complete("call", "read_file", result=result),
                original("call", "read_file", result=result))
            self.assertNotIn("/private", after.raw_output)
            self.assertNotIn("vision_analysis", after.raw_output)
        finally:
            tools.build_tool_complete = original

    def test_capture_reference_rejects_unknown_failed_and_malformed_shapes(self):
        capture_id = "computer_use_0123456789abcdef0123456789abcdef.png"
        valid = {"mode": "vision", "width": 200, "height": 100, "screenshot_path": "C:\\hermes\\cache\\images\\" + capture_id}
        self.assertEqual(json.loads(media.capture_reference(json.dumps(valid))), {"screenshot_path": capture_id})
        for changes in ({"mode": "ax"}, {"width": 0}, {"height": True}, {"width": 32_769},
                        {"screenshot_path": "/private/secret.png"}, {"screenshot_path": capture_id + ".exe"},
                        {"screenshot_path": "x" * 4_097}, {"screenshot_path": None}):
            self.assertIsNone(media.capture_reference(json.dumps({**valid, **changes})))
        for result in (None, "[]", "null", "[" * 2000, "x" * (media.MAX_RESULT_BYTES + 1)):
            self.assertIsNone(media.capture_reference(result))

    def test_process_alias_keeps_completion_tail_and_original_verdict(self):
        original = tools.build_tool_complete
        result = json.dumps({"status": "exited", "exit_code": 0,
            "output": "shell startup noise\n" * 70 + "Ran 3 tests\nOK\nCODEX_DELEGATION_fixture"})
        args = {"action": "wait", "session_id": "actual-process"}
        try:
            before = original("call", "process_manage", result=result, function_args=args, is_error=True)
            self.assertNotIn("CODEX_DELEGATION_fixture", str(before.content))
            polished = original("call", "process", result=result, function_args=args, is_error=True)
            self.assertTrue(media.install())
            after = tools.build_tool_complete("call", "process_manage", result=result, function_args=args, is_error=True)
            self.assertEqual(after.content, polished.content)
            self.assertIn("CODEX_DELEGATION_fixture", str(after.content))
            self.assertEqual(after.model_dump(exclude={"content"}), before.model_dump(exclude={"content"}))
            self.assertEqual(args, {"action": "wait", "session_id": "actual-process"})
            for other in ("unstructured", "[]", '{"count": 2}', "x" * (64 * 1024 + 1)):
                self.assertEqual(tools.build_tool_complete("call", "process_manage", result=other),
                    original("call", "process_manage", result=other))
        finally:
            tools.build_tool_complete = original

    def test_actual_formatter_retains_image_bytes_without_changing_receipt(self):
        original = tools.build_tool_complete
        structured = json.dumps({"_multimodal": True, "content": [
            {"type": "text", "text": "A generated image"},
            {"type": "image", "mimeType": "image/png", "data": "fixture-bytes"}]})
        try:
            before = original("call", "fixture_image", result=structured, is_error=True)
            self.assertTrue(media.install())
            after = tools.build_tool_complete("call", "fixture_image", result=structured, is_error=True)
            self.assertEqual(after.raw_output, structured)
            self.assertEqual(after.model_dump(exclude={"raw_output"}), before.model_dump(exclude={"raw_output"}))
            self.assertEqual(after.status, "failed")
            for result in ("ordinary text", "{'_multimodal': True}", '{"count": 2}', None):
                self.assertEqual(
                    tools.build_tool_complete("call", "fixture_image", result=result),
                    original("call", "fixture_image", result=result))
        finally:
            tools.build_tool_complete = original

    def test_bounds_formats_and_incompatible_api(self):
        for block in ({"type": "image_url", "image_url": {"url": "https://example.invalid/image"}},
                      {"type": "resource", "resource": {"mimeType": "image/png", "blob": "bytes"}}):
            self.assertTrue(media.image_result(json.dumps({"content": [block]})))
        self.assertFalse(media.image_result("x" * (media.MAX_RESULT_BYTES + 1)))
        self.assertFalse(media.image_result("[" * 2000))
        self.assertFalse(media.image_result('{"content": [{"type": "text", "text": "image"}]}'))
        original = tools.build_tool_complete
        try:
            tools.build_tool_complete = lambda unexpected: None
            self.assertFalse(media.install())
            self.assertIsNone(tools.build_tool_complete("unchanged"))
        finally:
            tools.build_tool_complete = original


if __name__ == "__main__":
    unittest.main()
