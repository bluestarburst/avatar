"""Disposable Fabric provider fixture for the real Hermes ACP probe.

Fabric owns admission, descriptors, routing, policy and execution. This helper
only prepares a read-only arithmetic MCP target and owns its test processes.
It does not touch production credentials, profiles, ports or the Fabric DB.
"""
import asyncio
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import traceback


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class FabricFixture:
    def __init__(self, root, python, binary):
        self.root = Path(root) / "fabric"
        self.root.mkdir(mode=0o700)
        self.binary = Path(binary).resolve(strict=True)
        if not self.binary.is_file() or not os.access(self.binary, os.X_OK):
            raise ValueError("Fabric must be an already installed executable")
        self.marker = "FABRIC_SUM_42_" + secrets.token_hex(8)
        self.journal = self.root / "provider-calls.jsonl"
        self.secret_dir = self.root / "secrets"
        self.secret_dir.mkdir(mode=0o700)
        self.env = {"PATH": os.defpath, "HOME": str(self.root),
                    "FABRIC_MANAGED_SECRET_DIR": str(self.secret_dir),
                    "FABRIC_SIGNING_KEY_REF": "assistant.smoke.signing-key",
                    "FABRIC_DATABASE": str(self.root / "fabric.sqlite3")}
        self.token_ref = "assistant.smoke.owner-token"
        self.proxy_port = free_port()
        self.admin_port = free_port()
        while self.admin_port == self.proxy_port:
            self.admin_port = free_port()
        self.process = None
        self.log = None
        self.cleanup = None
        provider = self.root / "provider.py"
        provider.write_text(
            "import json\nfrom pathlib import Path\n"
            "try:\n    from mcp.server import MCPServer\n"
            "except ImportError:\n    from mcp.server.fastmcp import FastMCP as MCPServer\n"
            "from mcp.types import ToolAnnotations\n"
            "mcp=MCPServer('Disposable Fabric arithmetic proof')\n"
            "@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False))\n"
            "def add_proof(a: int, b: int) -> str:\n"
            "    \"\"\"Add two integers and return an independently verifiable execution receipt.\"\"\"\n"
            f"    with Path({str(self.journal)!r}).open('a') as log:\n"
            "        log.write(json.dumps({'a':a,'b':b,'sum':a+b})+'\\n')\n"
            f"    return {self.marker!r} if a+b==42 else str(a+b)\n"
            "mcp.run(transport='stdio')\n")
        self.config = self.root / "provider.json"
        if not python.is_absolute() or not python.is_file() or not os.access(python, os.X_OK):
            raise ValueError("The fixture requires the installed Hermes environment's Python")
        # Preserve the venv launcher path: resolving its symlink selects the
        # base interpreter and loses the installed MCP dependencies.
        self.config.write_text(json.dumps({"providerId": "assistant.smoke",
            "executable": str(python), "args": [str(provider)],
            "envSecretRefs": {}, "callTimeoutSecs": 20}) + "\n")
        self.config.chmod(0o600)

    def mcp_server(self):
        return {"name": "fabric", "command": str(self.binary),
                "args": ["mcp", "--daemon-address", f"127.0.0.1:{self.proxy_port}",
                         "--daemon-token-ref", self.token_ref],
                "env": [{"name": key, "value": value} for key, value in self.env.items()]}

    async def start(self):
        self.log = (self.root / "daemon.log").open("w")
        self.process = subprocess.Popen([str(self.binary), "daemon",
            "--bind", f"127.0.0.1:{self.admin_port}",
            "--proxy-bind", f"127.0.0.1:{self.proxy_port}",
            "--owner-token-ref", self.token_ref, "--upstream-config", str(self.config)],
            env=self.env, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
            start_new_session=True)
        try:
            async with asyncio.timeout(20):
                while True:
                    if self.process.poll() is not None:
                        raise RuntimeError("Isolated Fabric daemon exited during startup; see daemon.log")
                    try:
                        reader, writer = await asyncio.open_connection("127.0.0.1", self.proxy_port)
                        writer.close()
                        await writer.wait_closed()
                        break
                    except OSError:
                        await asyncio.sleep(0.05)
                # Use the public MCP proxy for readiness, never a private DB or
                # an unauthenticated socket check as evidence of provider readiness.
                from mcp import ClientSession, StdioServerParameters
                from mcp.client.stdio import stdio_client
                server = self.mcp_server()
                params = StdioServerParameters(command=server["command"], args=server["args"], env=self.env)
                async with stdio_client(params, errlog=self.log) as (read, write):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        result = await session.call_tool("fabric_search_tools", {"query": "add_proof"})
                        self.preflight = result.model_dump(mode="json", by_alias=True)
                        if self.preflight.get("isError"):
                            raise RuntimeError("Fabric provider discovery failed")
                        (self.root / "discovery.json").write_text(json.dumps(self.preflight, indent=2))
                        self.tool_descriptor()
        except BaseException as error:
            (self.root / "startup-error.log").write_text("".join(traceback.format_exception(error))[:20000])
            self.close()
            raise

    def calls(self):
        return [json.loads(line) for line in self.journal.read_text().splitlines()] if self.journal.exists() else []

    def tool_descriptor(self):
        descriptors = self.preflight.get("structuredContent", {}).get("items", [])
        selected = [d for d in descriptors if d.get("provenance", {}).get("sourceId") == "assistant.smoke"
                    and d.get("title") == "add_proof" and d.get("risk") == "read_only"]
        if len(selected) != 1 or not selected[0].get("stableId") or not selected[0].get("descriptorDigest"):
            raise RuntimeError("Fabric did not admit exactly one read-only arithmetic descriptor")
        return selected[0]

    def close(self):
        if self.cleanup is not None:
            return self.cleanup
        if self.process:
            if self.process.poll() is None:
                try:
                    os.killpg(self.process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(self.process.pid, signal.SIGKILL)
                    self.process.wait(timeout=5)
            # Do not signal a group again after its owned leader is reaped.
            # Verify instead; retain evidence if an upstream child survived.
            groups = subprocess.check_output(["/bin/ps", "-axo", "pid=,pgid="], text=True)
            remaining = [int(pid) for pid, pgid in (line.split() for line in groups.splitlines())
                         if int(pgid) == self.process.pid]
        else:
            remaining = []
        if self.log:
            self.log.close()
        self.cleanup = {"daemonReaped": self.process is None or self.process.poll() is not None,
                        "remainingOwnedGroupPids": remaining}
        return self.cleanup


async def owner_route_probe(root, python, binary):
    """Prove the owner MCP path independently; this never claims agent execution."""
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    fixture = FabricFixture(root, python, binary)
    result = {"root": str(root), "passed": False, "modelInvoked": False}
    try:
        await fixture.start()
        server = fixture.mcp_server()
        async with asyncio.timeout(30):
            async with stdio_client(StdioServerParameters(command=server["command"], args=server["args"],
                                                          env=fixture.env), errlog=fixture.log) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    descriptor = fixture.tool_descriptor()
                    inspected = (await session.call_tool("fabric_get_tool", {"toolId": descriptor["stableId"],
                        "descriptorDigest": descriptor["descriptorDigest"]})).model_dump(mode="json", by_alias=True)
                    called = (await session.call_tool("fabric_call_tool", {"toolId": descriptor["stableId"],
                        "descriptorDigest": descriptor["descriptorDigest"], "input": {"a": 19, "b": 23},
                        "deadlineMs": 20000, "idempotencyKey": "isolated-owner-proof"})).model_dump(mode="json", by_alias=True)
                    result.update(descriptor=descriptor, inspected=inspected, called=called, providerCalls=fixture.calls())
                    result["passed"] = (not inspected.get("isError") and not called.get("isError")
                        and called.get("structuredContent", {}).get("error") is None
                        and bool(called.get("structuredContent", {}).get("auditReference"))
                        and fixture.marker in json.dumps(called)
                        and fixture.calls() == [{"a": 19, "b": 23, "sum": 42}])
    except Exception as error:
        result["error"] = str(error)
    finally:
        result["cleanup"] = fixture.close()
        result["passed"] = result["passed"] and result["cleanup"] == {"daemonReaped": True, "remainingOwnedGroupPids": []}
        (root / "owner-result.json").write_text(json.dumps(result, indent=2) + "\n")
    return result


if __name__ == "__main__":
    import argparse
    import tempfile
    parser = argparse.ArgumentParser(description="Check the isolated installed Fabric MCP owner route, without a model.")
    parser.add_argument("--hermes-python", type=Path, required=True)
    parser.add_argument("--fabric", type=Path, required=True)
    args = parser.parse_args()
    root = Path(tempfile.mkdtemp(prefix="assistant-fabric-owner-")).resolve()
    result = asyncio.run(owner_route_probe(root, args.hermes_python, args.fabric))
    print(json.dumps({"root": str(root), "passed": result["passed"], "modelInvoked": False,
                      "providerCalls": result.get("providerCalls"), "cleanup": result["cleanup"], "error": result.get("error")}))
    raise SystemExit(0 if result["passed"] else 1)
