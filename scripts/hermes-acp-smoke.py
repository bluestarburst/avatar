#!/usr/bin/env python3
"""Real Hermes ACP smoke checks; no production profile or credentials are loaded.

This is an integration probe, not an OS sandbox. Hermes retains its normal local
execution capabilities. Edit/coding cases grant approval for one exact fixture.
Evidence stays in the printed temporary directory, including failed runs.
"""
import argparse
import asyncio
import json
import os
import re
import secrets
import signal
import shlex
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import tempfile
from urllib.parse import urlparse

MARKER = "LOCAL_TOOL_OK"


class BrowserFixture:
    """An isolated loopback page; its receipt is never included in the prompt."""
    def __init__(self):
        self.title = "Hermes browser proof"
        self.marker = "BROWSER_PROOF_" + secrets.token_hex(8)
        self.requested = threading.Event()
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path != "/fixture":
                    self.send_error(404)
                    return
                body = (f"<!doctype html><title>{fixture.title}</title>"
                        f"<h1>Local browser fixture</h1><p>{fixture.marker}</p>").encode()
                fixture.requested.set()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_port}/fixture"
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=1)


def browser_evidence_passed(updates, title, marker):
    calls = {u.get("toolCallId") for u in updates
             if u.get("sessionUpdate") == "tool_call"
             and u.get("title", "").split(":", 1)[0] in ("browser_exec", "browser_snapshot")
             and u.get("toolCallId")}
    return any(u.get("sessionUpdate") == "tool_call_update"
               and u.get("toolCallId") in calls and u.get("status") == "completed"
               and all(value in json.dumps(u.get("content")) for value in (title, marker))
               for u in updates)


def mcp_evidence_passed(updates, marker):
    calls = {u.get("toolCallId") for u in updates
             if u.get("sessionUpdate") == "tool_call"
             and u.get("title") == "mcp__smoke__add"
             and u.get("rawInput") == {"a": 19, "b": 23}
             and u.get("toolCallId")}
    return any(u.get("sessionUpdate") == "tool_call_update"
               and u.get("toolCallId") in calls
               and u.get("status") == "completed"
               and marker in json.dumps(u.get("content")) for u in updates)


def fabric_evidence_passed(updates, marker, descriptor):
    calls = {u.get("toolCallId") for u in updates
             if u.get("sessionUpdate") == "tool_call"
             and u.get("title", "").split(":", 1)[0] == "mcp__fabric__fabric_call_tool"
             and isinstance(u.get("rawInput"), dict)
             and u["rawInput"].get("input") == {"a": 19, "b": 23}
             and u["rawInput"].get("descriptorDigest") == descriptor["descriptorDigest"]
             and u["rawInput"].get("toolId") == descriptor["stableId"]
             and isinstance(u["rawInput"].get("idempotencyKey"), str)
             and bool(u["rawInput"]["idempotencyKey"].strip())
             and u["rawInput"].get("deadlineMs") == 20000
             and u.get("toolCallId")}
    return any(u.get("sessionUpdate") == "tool_call_update"
               and u.get("toolCallId") in calls and u.get("status") == "completed"
               and marker in json.dumps(u.get("content")) for u in updates)


def approved_fixture(params, session, fixture):
    call = params.get("toolCall", {})
    edits = call.get("content", [])
    raw = call.get("rawInput", {})
    args = raw.get("arguments", {})
    return (
        isinstance(session, str) and bool(session) and params.get("sessionId") == session
        and call.get("kind") == "edit"
        and raw.get("tool") == "write_file"
        and args.get("path") == str(fixture)
        and args.get("content") in (MARKER, MARKER + "\n")
        and len(edits) == 1
        and edits[0].get("type") == "diff"
        and edits[0].get("path") == str(fixture)
        and edits[0].get("newText") in (MARKER, MARKER + "\n")
        and not fixture.is_symlink()
    )


def approved_patch(params, session, fixture, before, after):
    call = params.get("toolCall", {})
    raw = call.get("rawInput", {})
    args = raw.get("arguments", {})
    edits = call.get("content", [])
    old = args.get("old_string") if isinstance(args, dict) else None
    new = args.get("new_string") if isinstance(args, dict) else None
    exact_replacement = (isinstance(old, str) and bool(old) and isinstance(new, str)
                         and len(new) <= len(after) and before.count(old) == 1
                         and before.replace(old, new, 1) == after)
    return (
        bool(session) and params.get("sessionId") == session
        and call.get("kind") == "edit" and raw.get("tool") == "patch"
        and isinstance(args, dict)
        and set(args) <= {"path", "old_string", "new_string", "replace_all", "mode"}
        and args.get("path") == str(fixture)
        and exact_replacement
        and args.get("mode", "replace") == "replace"
        and args.get("replace_all", False) is False
        and len(edits) == 1 and edits[0].get("type") == "diff"
        and edits[0].get("path") == str(fixture)
        and edits[0].get("oldText") == before and edits[0].get("newText") == after
        and fixture.is_file() and not fixture.is_symlink()
        and fixture.read_text() == before
    )


def completed_tool(updates, name, marker=None, started_content=None):
    calls = {u.get("toolCallId") for u in updates
             if u.get("sessionUpdate") == "tool_call"
             and u.get("title", "").split(":", 1)[0] == name
             and u.get("toolCallId")
             and (started_content is None or started_content in json.dumps(u.get("content")))}
    return any(u.get("sessionUpdate") == "tool_call_update"
               and u.get("toolCallId") in calls and u.get("status") == "completed"
               and (marker is None or marker in json.dumps(u.get("content"))) for u in updates)


def terminal_evidence_passed(updates):
    calls = {u.get("toolCallId") for u in updates
             if u.get("sessionUpdate") == "tool_call" and u.get("kind") == "execute"
             and u.get("title", "").split(":", 1)[0] == "terminal" and u.get("toolCallId")}
    for update in updates:
        if (update.get("sessionUpdate") != "tool_call_update"
                or update.get("toolCallId") not in calls
                or update.get("kind") != "execute" or update.get("status") != "completed"):
            continue
        texts = []
        for block in update.get("content") or []:
            if not isinstance(block, dict):
                continue
            content = block.get("content", block)
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                texts.append(content["text"])
        # Hermes renders the colon inside **exit_code:**. Parse the actual
        # text fields, rather than JSON-escaped prose or guessed model output.
        text = "\n".join(texts).replace("**", "")
        if (re.search(r"(?:^|\n)\s*(?:-\s*)?exit_code:\s*0\s*(?:\n|$)", text)
                and re.search(r"(?:^|\n)\s*(?:-\s*)?output:\s*" + re.escape(MARKER) + r"\s*(?:\n|$)", text)):
            return True
    return False


def prepare_median_fixture(root, workspace, marker_prefix):
    """Synthetic task and independent verifier; no delegated agent is launched."""
    subprocess.run(["git", "init", "--quiet", str(workspace)], check=True, timeout=10)
    marker = marker_prefix + secrets.token_hex(8)
    source = workspace / "median.py"
    source.write_text("def median(values):\n    return sum(values) / len(values)\n")
    tests = workspace / "test_median.py"
    tests.write_text('''import unittest
from median import median

class MedianTests(unittest.TestCase):
    def test_cases(self):
        for values, expected in [([9, 1, 2], 2), ([1, 8, 3, 5], 4),
                                 ([-9, -2, -3], -3), ([5], 5),
                                 ([2, 2, 100], 2), ([1.5, 3.5, 2.5], 2.5)]:
            with self.subTest(values=values):
                self.assertEqual(median(values), expected)
    def test_does_not_mutate_input(self):
        values = [9, 1, 2]
        median(values)
        self.assertEqual(values, [9, 1, 2])
    def test_empty_input(self):
        with self.assertRaises(ValueError):
            median([])

if __name__ == "__main__":
    unittest.main()
''')
    task = workspace / "TASK.md"
    task.write_text("Fix median.py: return the statistical median, including even-length "
        "and unsorted lists. Preserve the input. Raise ValueError for empty input. "
        "Change only median.py, keep tests unchanged, use only the standard library, "
        "and run python3 -m unittest test_median.py. Do not install anything, use "
        "network tools, or commit. Report the result briefly.\n")
    import hashlib
    protected = {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in (tests, task)}
    write_fixture_verifier(root, workspace, protected, marker)
    return {"marker": marker, "source": str(source),
            "sourceBefore": source.read_text(), "protected": protected}


def write_fixture_verifier(root, workspace, protected, marker):
    (root / "verify_delegation.py").write_text("import hashlib, pathlib, subprocess, sys\n"
        f"expected = {protected!r}\n"
        "assert all(hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest() == h for p, h in expected.items()), 'Protected fixture changed'\n"
        f"subprocess.run([sys.executable, '-m', 'unittest', 'test_median.py'], cwd={str(workspace)!r}, check=True, timeout=20)\n"
        f"print({marker!r})\n")


def prepare_codex_fixture(root, workspace):
    """Fixture only. Hermes still chooses/invokes its upstream delegation tools."""
    if not shutil.which("codex"):
        raise RuntimeError("Codex CLI must already be installed; this probe never installs it")
    fixture = prepare_median_fixture(root, workspace, "CODEX_DELEGATION_")
    command = (shlex.join(["codex", "exec", "--ignore-user-config", "--ephemeral",
        "--sandbox", "workspace-write", "--json", "-C", str(workspace),
        "-o", str(workspace / "codex-report.md"), "Read TASK.md and complete that task."])
        + " > " + shlex.quote(str(workspace / "codex-events.jsonl"))
        + " 2> " + shlex.quote(str(workspace / "codex-stderr.log"))
        + " && " + shlex.join(["python3", str(root / "verify_delegation.py")]))
    return {**fixture, "command": command,
            "events": str(workspace / "codex-events.jsonl")}


def approved_codex_command(params, session, command):
    call = params.get("toolCall", {})
    return (bool(session) and params.get("sessionId") == session
            and call.get("kind") == "execute"
            and call.get("rawInput", {}).get("command") == command)


def codex_artifact_evidence(fixture):
    import hashlib
    path = Path(fixture["events"])
    events = [json.loads(line) for line in path.read_text().splitlines()] if path.is_file() else []
    return {"delegatedTurnCompleted": any(e.get("type") == "turn.completed" for e in events),
            "delegatedFileChange": any(e.get("type") == "item.completed"
                and e.get("item", {}).get("type") == "file_change"
                and e.get("item", {}).get("status") == "completed" for e in events),
            "sourceChanged": Path(fixture["source"]).read_text() != fixture["sourceBefore"],
            "protectedFixtureUnchanged": all(hashlib.sha256(Path(p).read_bytes()).hexdigest() == h
                for p, h in fixture["protected"].items())}


async def run(args):
    binary = args.hermes_acp.resolve(strict=True)
    endpoint = urlparse(args.endpoint)
    if endpoint.scheme != "http" or endpoint.hostname not in ("127.0.0.1", "localhost", "::1") or endpoint.username or endpoint.password:
        raise ValueError("The smoke check requires a local HTTP model endpoint without credentials.")
    root = Path(tempfile.mkdtemp(prefix="as-codex-", dir="/tmp" if os.sys.platform == "darwin" else None) if args.case == "codex"
                else tempfile.mkdtemp(prefix="assistant-acp-smoke-")).resolve()
    print(f"Evidence: {root}", flush=True)
    home, workspace = root / "home", root / "workspace"
    home.mkdir(); workspace.mkdir()
    fixture = workspace / "proof.txt"
    codex_fixture = prepare_codex_fixture(root, workspace) if args.case == "codex" else None
    code_marker = "CODE_TOOL_" + secrets.token_hex(8)
    code_before = f'def answer():\n    return 41\n\nprint("{code_marker}:" + str(answer()))\n'
    code_after = code_before.replace("return 41", "return 42")
    code_command = None
    if args.case == "coding":
        fixture = workspace / "proof.py"
        fixture.write_text(code_before)
        code_command = shlex.join([str(binary.parent / "python"), str(fixture)])
    mcp_servers = []
    mcp_marker = "MCP_SUM_42_" + secrets.token_hex(8)
    if args.case == "mcp":
        server = root / "arithmetic_mcp.py"
        server.write_text("try:\n    from mcp.server import MCPServer\n"
            "except ImportError:\n    from mcp.server.fastmcp import FastMCP as MCPServer\n"
            "mcp = MCPServer('Isolated arithmetic proof')\n"
            "@mcp.tool()\n"
            "def add(a: int, b: int) -> str:\n"
            "    \"Add two integers and return the result receipt.\"\n"
            f"    return {mcp_marker!r} if a + b == 42 else str(a + b)\n"
            "mcp.run(transport='stdio')\n")
        python = binary.parent / ("python.exe" if os.name == "nt" else "python")
        if not python.is_file():
            raise RuntimeError("MCP probe needs the Hermes environment's Python interpreter")
        mcp_servers = [{"name": "smoke", "command": str(python), "args": [str(server)], "env": []}]
    config = {"model": {"default": args.model, "provider": "ollama", "base_url": args.endpoint,
                        "context_length": 65536, "ollama_num_ctx": 65536},
              "auxiliary": {"title_generation": {"enabled": False}},
              "platform_toolsets": {"acp": ["hermes-acp", "computer_use", "cronjob", "image_gen", "tts"]}}
    if args.tool_search != "default":
        config["tools"] = {"tool_search": {"enabled": args.tool_search}}
    if args.case == "browser":
        config["browser"] = {"cloud_provider": "local", "use_real_profile": False}
    if codex_fixture:
        config["platform_toolsets"]["acp"] = ["terminal", "skills"]
        config["terminal"] = {"cwd": str(workspace)}
    (home / "config.yaml").write_text(json.dumps(config))
    env = {key: os.environ[key] for key in ("PATH", "HOME", "LANG", "TMPDIR", "SYSTEMROOT") if key in os.environ}
    env.update(HERMES_HOME=str(home), HERMES_INFERENCE_PROVIDER="ollama", HERMES_INFERENCE_MODEL=args.model)
    if codex_fixture:
        env["TERMINAL_CWD"] = str(workspace)
        sync = subprocess.run([str(binary.parent / "python"), "-c",
            "from tools.skills_sync import sync_skills; assert sync_skills(quiet=True)['total_bundled'] > 0"],
            cwd=workspace, env=env, capture_output=True, text=True, timeout=30)
        (root / "skills-preflight.log").write_text(sync.stderr)
        if sync.returncode:
            raise RuntimeError("Hermes bundled-skill bootstrap failed; no delegation launched")
        (root / "codex-fixture.json").write_text(json.dumps(codex_fixture, indent=2))
    events, permissions = [], []
    event_log = (root / "events.jsonl").open("w")
    session = None
    cancel_sent_at = None
    codex_approved = False
    stderr = (root / "stderr.log").open("w")
    process = await asyncio.create_subprocess_exec(str(binary), cwd=workspace, env=env,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=stderr, limit=2 * 1024 * 1024, start_new_session=os.name == "posix")

    async def send(value):
        process.stdin.write((json.dumps(value) + "\n").encode())
        await process.stdin.drain()

    async def request(request_id, method, params):
        nonlocal cancel_sent_at, codex_approved
        await send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        while True:
            if request_id == 3 and cancel_sent_at is not None:
                remaining = 10 - (asyncio.get_running_loop().time() - cancel_sent_at)
                line = await asyncio.wait_for(process.stdout.readline(), max(0, remaining))
            else:
                line = await process.stdout.readline()
            if not line:
                raise RuntimeError("Hermes ACP closed before returning a result; inspect stderr.log")
            message = json.loads(line)
            events.append(message)
            event_log.write(json.dumps(message) + "\n")
            event_log.flush()
            if len(events) > 10000:
                raise RuntimeError("ACP event limit exceeded")
            if message.get("id") == request_id and "method" not in message:
                if "error" in message:
                    raise RuntimeError(str(message["error"]))
                return message["result"]
            update = message.get("params", {}).get("update", {})
            if (args.case == "cancel" and request_id == 3 and cancel_sent_at is None
                    and message.get("method") == "session/update"
                    and message.get("params", {}).get("sessionId") == session
                    and update.get("sessionUpdate") == "agent_message_chunk"
                    and update.get("content", {}).get("text")):
                cancel_sent_at = asyncio.get_running_loop().time()
                await send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": session}})
            if "id" not in message or "method" not in message:
                continue
            if message["method"] == "session/request_permission":
                params = message.get("params", {})
                allow = (args.case == "edit" and approved_fixture(params, session, fixture)
                         or args.case == "coding" and approved_patch(params, session, fixture, code_before, code_after)
                         or args.case == "codex" and not codex_approved
                         and approved_codex_command(params, session, codex_fixture["command"]))
                kind = "allow_once" if allow else "reject_once"
                option = next((o for o in params.get("options", []) if o.get("kind") == kind), None)
                outcome = {"outcome": "selected", "optionId": option["optionId"]} if option else {"outcome": "cancelled"}
                permissions.append({"allowed": bool(allow and option), "toolCallId": params.get("toolCall", {}).get("toolCallId")})
                if args.case == "codex" and allow and option:
                    codex_approved = True
                await send({"jsonrpc": "2.0", "id": message["id"], "result": {"outcome": outcome}})
            else:
                await send({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "Unsupported smoke client method"}})

    result = {"case": args.case, "model": args.model, "passed": False}
    browser_fixture = None
    fabric_fixture = None
    try:
        if args.case == "fabric":
            if not args.fabric:
                raise ValueError("The Fabric case requires --fabric pointing to an installed executable")
            from lib.hermes_fabric_smoke import FabricFixture
            fabric_fixture = FabricFixture(root, binary.parent / "python", args.fabric)
            await fabric_fixture.start()
            mcp_servers = [fabric_fixture.mcp_server()]
        if args.case == "browser":
            browser_fixture = BrowserFixture()
            (root / "browser-fixture.json").write_text(json.dumps({
                "url": browser_fixture.url, "title": browser_fixture.title,
                "marker": browser_fixture.marker}, indent=2))
        async with asyncio.timeout(args.timeout):
            await request(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {
                "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
                "clientInfo": {"name": "assistant-acp-smoke", "version": "1"}})
            session = (await request(2, "session/new", {"cwd": str(workspace), "mcpServers": mcp_servers}))["sessionId"]
            prompts = {
                "stream": "Reply with only OK.",
                "mcp": "Use the smoke MCP add tool with a=19 and b=23. Do not use terminal, files, or any other tool. Report the tool result exactly.",
                "coding": f"In {workspace}, use search_files to find 'return 41' in proof.py. Use read_file on {fixture}. Use patch to replace exactly 'return 41' with 'return 42' in that file. Then use terminal with command {code_command} and background false to verify the program. Report its output. Do not use other tools or modify other files.",
                "cancel": "Without using tools, write the numbers from 1 to 1000, one number per line. Do not abbreviate or stop early.",
                "terminal": "Use terminal with command printf LOCAL_TOOL_OK and background false. Omit notify and heartbeat; those are invalid for foreground commands. Do not call any other tool. Report only the terminal result.",
                "edit": f"Use write_file to create {fixture} containing exactly LOCAL_TOOL_OK. Then use read_file on that exact file and report the text read. Do not modify any other file.",
            }
            if codex_fixture:
                terminal_args = json.dumps({"command": codex_fixture["command"], "workdir": str(workspace),
                    "background": True, "pty": True, "notify": True})
                prompts["codex"] = ("Read the bundled codex skill using skill_view name=codex. "
                    f"Then call terminal exactly once with these exact JSON arguments: {terminal_args}. "
                    "Use process_manage action=wait with timeout=60 and the ACTUAL session_id returned "
                    "by terminal. If still running, wait on the same session_id. Never launch the task "
                    "twice. Report the final command output and exit code. Do not modify files yourself, "
                    "run other commands, install anything, bypass sandboxing or change credentials.")
            if browser_fixture:
                prompts["browser"] = (f"Use the browser tools to visit {browser_fixture.url} and read its page title and verification code. "
                    "For browser_exec, navigate with new_tab(url), then print(js('document.title')) and print(js('document.body.innerText')); "
                    "only printed values are returned from this Python tool. If using browser_navigate, follow it with browser_snapshot. "
                    "Report the exact title and code read from the browser result. Do not use terminal, files, or other tools.")
            if fabric_fixture:
                prompts["fabric"] = ("Use Fabric's MCP tools to search for add_proof in the assistant.smoke provider. "
                    "First use tool_search with queries=[\"fabric_search_tools\",\"fabric_get_tool\",\"fabric_call_tool\"]. "
                    "For a deferred call, tool_call requires calls=[{\"name\":\"mcp__fabric__fabric_search_tools\","
                    "\"arguments\":{\"query\":\"add_proof\"}}]; never pass queries/names to tool_call. "
                    "Inspect the returned tool descriptor, then call that exact toolId and descriptorDigest "
                    "with input {\"a\":19,\"b\":23}, a nonempty unique idempotencyKey and deadlineMs=20000. "
                    "Report the actual execution receipt exactly. Use only Fabric search, get and call; "
                    "do not propose/install capabilities, change policy, use terminal/files or invoke other tools.")
            response = await request(3, "session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": prompts[args.case]}]})
            if args.case == "cancel":
                result["cancelStopReason"] = response.get("stopReason")
                result["cancelLatencySeconds"] = (asyncio.get_running_loop().time() - cancel_sent_at) if cancel_sent_at is not None else None
                if cancel_sent_at is None or response.get("stopReason") != "cancelled":
                    raise RuntimeError("Hermes did not confirm cancellation of the streaming prompt")
                boundary = len(events)
                response = await request(4, "session/prompt", {"sessionId": session,
                    "prompt": [{"type": "text", "text": "Ignore the previous counting request. Reply with only OK. Do not use tools."}]})
                result["reusedSession"] = True
            else:
                boundary = 0
            updates = [e.get("params", {}).get("update", {}) for e in events[boundary:]
                       if e.get("method") == "session/update"
                       and e.get("params", {}).get("sessionId") == session]
            chunks = [u.get("content", {}).get("text", "") for u in updates if u.get("sessionUpdate") == "agent_message_chunk"]
            completed = [u for u in updates if u.get("sessionUpdate") == "tool_call_update" and u.get("status") == "completed"]
            result.update(stopReason=response.get("stopReason"), text="".join(chunks), chunks=len(chunks), permissions=permissions,
                          completedTools=len(completed))
            if args.case in ("stream", "cancel"):
                passed = result["text"].strip() == "OK" and len(chunks) > 0
            elif args.case == "mcp":
                result["toolEvidencePassed"] = mcp_evidence_passed(updates, mcp_marker)
                result["responseFormatPassed"] = result["text"].strip() == mcp_marker
                passed = result["toolEvidencePassed"] and result["responseFormatPassed"]
            elif args.case == "fabric":
                result["providerCalls"] = fabric_fixture.calls()
                result["fabricDescriptor"] = fabric_fixture.tool_descriptor()
                result["searchPassed"] = completed_tool(updates, "mcp__fabric__fabric_search_tools")
                result["descriptorInspected"] = completed_tool(updates, "mcp__fabric__fabric_get_tool")
                result["toolEvidencePassed"] = fabric_evidence_passed(updates, fabric_fixture.marker, fabric_fixture.tool_descriptor())
                result["responseReportedReceipt"] = fabric_fixture.marker in result["text"]
                result["providerExecutedOnce"] = result["providerCalls"] == [{"a": 19, "b": 23, "sum": 42}]
                passed = all(result[key] for key in ("searchPassed", "descriptorInspected", "toolEvidencePassed", "responseReportedReceipt", "providerExecutedOnce"))
            elif args.case == "terminal":
                result["toolEvidencePassed"] = terminal_evidence_passed(updates)
                result["responseFormatPassed"] = result["text"].strip() == MARKER
                passed = result["toolEvidencePassed"] and result["responseFormatPassed"]
            elif args.case == "codex":
                result.update(codex_artifact_evidence(codex_fixture))
                result["skillLoaded"] = completed_tool(updates, "skill_view", "Codex CLI")
                result["delegationLaunched"] = completed_tool(updates, "terminal", started_content=codex_fixture["command"])
                result["processReceipt"] = completed_tool(updates, "process_manage", codex_fixture["marker"])
                result["responseReportedReceipt"] = codex_fixture["marker"] in result["text"]
                passed = all(result[key] for key in ("delegatedTurnCompleted", "delegatedFileChange",
                    "sourceChanged", "protectedFixtureUnchanged", "skillLoaded", "delegationLaunched",
                    "processReceipt", "responseReportedReceipt"))
            elif args.case == "coding":
                result["searchPassed"] = completed_tool(updates, "search_files", "return 41")
                result["readPassed"] = completed_tool(updates, "read_file", code_marker)
                result["patchPassed"] = (completed_tool(updates, "patch")
                    and any(p["allowed"] for p in permissions)
                    and fixture.is_file() and not fixture.is_symlink() and fixture.read_text() == code_after)
                result["executePassed"] = completed_tool(updates, "terminal", code_marker + ":42", code_command)
                result["responseReportedReceipt"] = code_marker + ":42" in result["text"]
                passed = all(result[key] for key in ("searchPassed", "readPassed", "patchPassed", "executePassed", "responseReportedReceipt"))
            elif args.case == "browser":
                result["pageRequested"] = browser_fixture.requested.is_set()
                result["toolEvidencePassed"] = browser_evidence_passed(updates, browser_fixture.title, browser_fixture.marker)
                result["responseReportedReceipt"] = all(value in result["text"] for value in (browser_fixture.title, browser_fixture.marker))
                passed = all(result[key] for key in ("pageRequested", "toolEvidencePassed", "responseReportedReceipt"))
            else:
                passed = fixture.is_file() and not fixture.is_symlink() and fixture.read_text().strip() == MARKER and any(p["allowed"] for p in permissions) and any(u.get("kind") == "read" and MARKER in json.dumps(u.get("content")) for u in completed)
            result["passed"] = passed and result["stopReason"] == "end_turn"
    except Exception as error:
        result["error"] = str(error) or type(error).__name__
    finally:
        if browser_fixture:
            browser_fixture.close()
        if process.returncode is None:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), 10)
            except asyncio.TimeoutError:
                process.kill(); await process.wait()
        if os.name == "posix":
            # The probe owns this process group; do not leave tool children behind.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if fabric_fixture:
            result["providerCalls"] = fabric_fixture.calls()
            result["fabricCleanup"] = fabric_fixture.close()
            result["fabricDaemonReaped"] = result["fabricCleanup"]["daemonReaped"] and not result["fabricCleanup"]["remainingOwnedGroupPids"]
            if not result["fabricDaemonReaped"]:
                result["passed"] = False
        if codex_fixture:
            # PTY children can own a separate process group. Use this isolated
            # home's upstream recovery/kill contract instead of assuming that
            # terminating ACP also terminated the delegated process tree.
            cleanup_code = ("import json, sys; from tools.process_registry import process_registry as r; "
                "recovered=r.recover_from_checkpoint(); "
                "owned=[s['session_id'] for s in r.list_sessions() "
                "if r.get(s['session_id']).command == sys.argv[1] "
                "and r.get(s['session_id']).cwd == sys.argv[2]]; "
                "results=[r.kill_process(s, source='assistant.probe.cleanup') for s in owned]; "
                "remaining=[s for s in r.list_sessions() if s['status']=='running']; "
                "print(json.dumps({'recovered':recovered,'results':results,'remaining':remaining})); "
                "sys.exit(bool(remaining))")
            try:
                cleanup = subprocess.run([str(binary.parent / "python"), "-c", cleanup_code,
                    codex_fixture["command"], str(workspace)], cwd=workspace, env=env,
                    capture_output=True, text=True, timeout=30)
                (root / "delegation-cleanup.log").write_text(cleanup.stderr)
                result["delegationCleanup"] = json.loads(cleanup.stdout)
                result["ownedDelegationReaped"] = cleanup.returncode == 0
            except Exception as error:
                result["ownedDelegationReaped"] = False
                result["delegationCleanupError"] = str(error)
            if not result["ownedDelegationReaped"]:
                result["passed"] = False
        stderr.close()
        event_log.close()
        (root / "events.json").write_text(json.dumps(events, indent=2))
        (root / "result.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes-acp", type=Path, required=True)
    parser.add_argument("--model", default="qwen3.5:0.8b")
    parser.add_argument("--endpoint", default="http://127.0.0.1:11434/v1")
    parser.add_argument("--case", choices=("stream", "terminal", "edit", "cancel", "mcp", "fabric", "coding", "browser", "codex"), default="terminal")
    parser.add_argument("--fabric", type=Path, help="Already installed Fabric CLI; required only for --case fabric")
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--tool-search", choices=("default", "off", "on"), default="default",
                        help="Compare Hermes tool discovery modes in the isolated profile only.")
    raise SystemExit(asyncio.run(run(parser.parse_args())))
