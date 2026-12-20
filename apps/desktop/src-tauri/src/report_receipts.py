"""Native report receipts and the ACP result formatter for Hermes tool results.

markdown_reference turns a verified markdown write into a presentation receipt
(path and digest, never the body); the native lane and the ACP companion use it.
install() patches Hermes' ACP formatter. Only the ACP companion e2e installs it;
the product's ACP entry does not yet. Hermes still owns execution: no tool
execution, URL fetching, or changes to installed Hermes source.
"""

import functools
import hashlib
import inspect
import json
import re
import sys

MAX_RESULT_BYTES = 24 * 1024 * 1024
MAX_TEXT_BYTES = 64 * 1024


def mcp_display(result):
    """Render the actual MCP handler result, including errors, within the text budget.

    Unwrap only Hermes' exact single-field text envelope. Keep all fields in
    other structured results; no status inference or tool execution happens here.
    Oversized text has an explicit head/tail omission marker, never a silent cut.
    """
    if not isinstance(result, str) or len(result) > MAX_RESULT_BYTES:
        return None
    if len(result.encode("utf-8")) > MAX_RESULT_BYTES:
        return None
    text = result
    try:
        value = json.loads(text)
        if isinstance(value, dict) and set(value) == {"result"} and isinstance(value["result"], str):
            text = value["result"]
            try:
                value = json.loads(text)
            except (ValueError, RecursionError):
                value = None
        if isinstance(value, (dict, list)):
            text = json.dumps(value, ensure_ascii=False, indent=2)
    except (ValueError, RecursionError):
        pass
    encoded = text.encode("utf-8")
    if len(encoded) <= MAX_TEXT_BYTES:
        return text
    marker = "\n\n[Tool result exceeds the 64 KiB display limit; middle omitted.]\n\n"
    budget = MAX_TEXT_BYTES - len(marker.encode("utf-8"))
    head = encoded[:budget // 2].decode("utf-8", errors="ignore")
    tail = encoded[-(budget - budget // 2):].decode("utf-8", errors="ignore")
    return head + marker + tail


def image_block(value):
    if not isinstance(value, dict):
        return False
    kind = value.get("type")
    return kind in ("image", "image_url") or (
        kind == "resource" and isinstance(value.get("resource"), dict)
        and str(value["resource"].get("mimeType", "")).startswith("image/")
    )


def image_result(result):
    if not isinstance(result, str) or len(result) > MAX_RESULT_BYTES:
        return False
    if len(result.encode("utf-8")) > MAX_RESULT_BYTES:
        return False
    try:
        value = json.loads(result)
    except (ValueError, RecursionError):
        return False
    if image_block(value):
        return True
    blocks = value.get("content") if isinstance(value, dict) else None
    return isinstance(blocks, list) and len(blocks) <= 256 and any(map(image_block, blocks))


def install():
    """Fail open to the official entry point on an incompatible formatter API."""
    try:
        from acp_adapter import tools
        original = tools.build_tool_complete
        # Hermes imports this formatter into its live event and replay modules.
        # Startup may already have loaded them through lifecycle qualification.
        # Patch only the inspected identical aliases; preserve a foreign plugin.
        consumers = [sys.modules[name] for name in ("acp_adapter.events", "acp_adapter.server") if name in sys.modules]
        if any(getattr(module, "build_tool_complete", None) is not original for module in consumers):
            raise TypeError("unsupported formatter consumer")
        signature = inspect.signature(original)
        if "result" not in signature.parameters:
            raise TypeError("unsupported formatter")
        probe = original("assistant-media-contract", "fixture_image", result="ok")
        if not hasattr(probe, "raw_output") or not callable(getattr(probe, "model_copy", None)):
            raise TypeError("unsupported ACP model")

        @functools.wraps(original)
        def complete(*args, **kwargs):
            update = original(*args, **kwargs)
            bound = signature.bind(*args, **kwargs)
            result = bound.arguments.get("result")
            changes = {}
            name = bound.arguments.get("tool_name")
            if name == "write_file" and update.status == "completed":
                report = markdown_reference(result, bound.arguments.get("function_args"))
                if report is not None:
                    changes["raw_output"] = report
            if isinstance(name, str) and name.startswith("mcp__") and not image_result(result):
                display = mcp_display(result)
                if display is not None:
                    from acp import tool_content, text_block
                    changes["content"] = [tool_content(text_block(display))]
            if bound.arguments.get("tool_name") == "process_manage" and process_result(result):
                bound.arguments["tool_name"] = "process"
                # Copy presentation only. Call identity, status/error verdict,
                # kind and raw output still come from the actual upstream call.
                polished = original(*bound.args, **bound.kwargs)
                changes["content"] = polished.content
            if update.raw_output is None and image_result(result):
                changes["raw_output"] = result
            elif (update.raw_output is None and bound.arguments.get("tool_name") == "computer_use"
                  and update.status == "completed"):
                capture = capture_reference(result)
                if capture is not None:
                    changes["raw_output"] = capture
            return update.model_copy(update=changes) if changes else update

        tools.build_tool_complete = complete
        for module in consumers:
            module.build_tool_complete = complete
        return True
    except Exception:
        # This presentation-only probe must never prevent the official server
        # from starting after an upstream API change. Never log tool payloads.
        print("[assistant-media] Hermes ACP image formatter compatibility unavailable.", file=sys.stderr)
        return False


def process_result(result):
    if not isinstance(result, str) or len(result) > 64 * 1024:
        return False
    if len(result.encode("utf-8")) > 64 * 1024:
        return False
    try:
        value = json.loads(result)
    except (ValueError, RecursionError):
        return False
    return isinstance(value, dict) and any(key in value for key in (
        "output", "new_output", "log", "stdout", "error", "stderr", "processes", "status"))


def markdown_reference(result, arguments):
    """No filesystem access here: the native host verifies the completed write.

    Keep only the native writer's resolved path and the expected exact bytes'
    digest, never the model's report body in a presentation event.
    """
    if not isinstance(result, str) or len(result) > MAX_TEXT_BYTES or not isinstance(arguments, dict):
        return None
    try:
        value = json.loads(result)
    except (ValueError, RecursionError):
        return None
    if not isinstance(value, dict) or value.get("error") or value.get("verified") is not True:
        return None
    path = value.get("resolved_path")
    content = arguments.get("content")
    if not isinstance(path, str) or len(path) > 4096 or not isinstance(content, str):
        return None
    parts = re.split(r"[/\\]", path)
    if len(parts) < 2 or parts[-2] != ".assistant-reports" or not re.fullmatch(r"[A-Za-z0-9_.-]{1,125}\.md", parts[-1]):
        return None
    try:
        data = content.encode("utf-8")
    except UnicodeError:
        return None
    if not 0 < len(data) <= 1024 * 1024 or type(value.get("bytes_written")) is not int or value["bytes_written"] != len(data):
        return None
    return json.dumps({"assistantMarkdownReport": {"path": path, "sha256": hashlib.sha256(data).hexdigest(), "byteLength": len(data)}})


def capture_reference(result):
    """Retain the saved frame when auxiliary vision returns a text-only capture.

    Hermes' display caps fields after the element tree, often dropping the
    screenshot_path. Copy only its cache filename, not the tree, paths or vision
    provider output. This is presentation metadata, never permission to read an
    arbitrary path; the native reader validates the cache file and saves a receipt.
    """
    if not isinstance(result, str) or len(result) > MAX_RESULT_BYTES:
        return None
    if len(result.encode("utf-8")) > MAX_RESULT_BYTES:
        return None
    try:
        value = json.loads(result)
    except (ValueError, RecursionError):
        return None
    if not isinstance(value, dict) or value.get("mode") not in ("som", "vision"):
        return None
    if any(type(value.get(key)) is not int or not 0 < value[key] <= 32_768 for key in ("width", "height")):
        return None
    path = value.get("screenshot_path")
    if not isinstance(path, str) or len(path) > 4_096:
        return None
    filename = re.split(r"[/\\]", path)[-1]
    if not re.fullmatch(r"computer_use_[0-9a-f]{32}\.(png|jpe?g)", filename):
        return None
    return json.dumps({"screenshot_path": filename})


if __name__ == "__main__":
    install()
    from acp_adapter.entry import main
    main()
