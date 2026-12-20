"""Public Hermes edges only: documented files, plugin API, admission ledger.

No private Hermes import. A repeated submission_id is the same admission.
"""
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest


SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")


class PublicHermesEdge(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SOURCE, "ASSISTANT_TEST_HERMES_SOURCE")
        if SOURCE not in sys.path:
            sys.path.insert(0, SOURCE)

    def test_install_stamp_is_the_pinned_release(self):
        backend = (Path(__file__).resolve().parents[1] / "src-tauri/src/hermes_backend.rs").read_text(encoding="utf-8")
        pinned = dict(re.findall(r'const HERMES_NATIVE_QUALIFIED_(VERSION|COMMIT): &str = "([^"]+)";', backend))
        stamp = json.loads((Path(SOURCE) / "install-stamp.json").read_text())
        self.assertEqual(stamp["baseVersion"], pinned["VERSION"])
        self.assertEqual(stamp["displayVersion"], pinned["VERSION"])
        self.assertEqual(stamp["commit"], pinned["COMMIT"])

    def test_plugin_api_publishes_the_session_store(self):
        catalog = json.loads((Path(SOURCE) / "hermes_cli/data/plugin_api.json").read_text())
        names = {entry for group in catalog["groups"] for entry in group["entries"]}
        for required in (
            "persistence",
            "persistence.conversation.sessions",
            "persistence_assembly",
            "tools.approval:resolve_gateway_approval",
        ):
            self.assertIn(required, names)
        from persistence_assembly import open_persistence, profile_scope
        from persistence.conversation.sessions import NewSession
        import tools.approval as approval
        self.assertTrue(callable(open_persistence))
        self.assertTrue(callable(profile_scope))
        self.assertTrue(callable(approval.resolve_gateway_approval))
        self.assertTrue(NewSession)

    def test_the_same_submission_id_is_one_admission(self):
        from persistence_assembly import open_persistence, profile_scope
        from persistence.conversation.sessions import NewSession
        with tempfile.TemporaryDirectory(prefix="assistant-public-edge-") as home:
            store = open_persistence(profile_scope(home=Path(home)))
            try:
                store.sessions.create(NewSession(session_id="public-session", source="contract"))
                epoch = store.runtime.begin_epoch(instance_id="assistant")
                first, created = store.admissions.admit(
                    epoch=epoch, principal_id="assistant", session_id="public-session",
                    request_id="submission-1", payload={"text": "hello"})
                again, replayed = store.admissions.admit(
                    epoch=epoch, principal_id="assistant", session_id="public-session",
                    request_id="submission-1", payload={"text": "hello"})
                found = store.admissions.find(
                    principal_id="assistant", session_id="public-session", request_id="submission-1")
            finally:
                store.close()
        self.assertTrue(created)
        self.assertFalse(replayed)
        self.assertEqual(first.admission_id, again.admission_id)
        self.assertEqual(found.admission_id, first.admission_id)
        self.assertEqual(found.status, "queued")

    def test_windows_acp_stdout_binding_writes_bytes_to_original_buffer(self):
        import importlib.util
        import io
        from acp import stdio

        lifecycle_path = Path(__file__).parents[1] / "src-tauri/src/hermes_acp_lifecycle.py"
        spec = importlib.util.spec_from_file_location("hermes_acp_lifecycle_edge", lifecycle_path)
        lifecycle = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(lifecycle)

        raw_protocol = io.BytesIO()
        raw_rebound = io.BytesIO()
        protocol_stdout = io.TextIOWrapper(raw_protocol, encoding="utf-8")
        rebound_stdout = io.TextIOWrapper(raw_rebound, encoding="utf-8")
        original_transport = stdio._StdoutTransport
        original_stdout = sys.stdout
        try:
            lifecycle.bind_windows_acp_stdout(protocol_stdout)
            sys.stdout = rebound_stdout
            transport = stdio._StdoutTransport()
            transport.write(b'{"jsonrpc":"2.0","id":1,"result":{}}\n')
            transport.close()
            transport.write(b'{"jsonrpc":"2.0","id":2,"result":{}}\n')
        finally:
            stdio._StdoutTransport = original_transport
            sys.stdout = original_stdout
        self.assertEqual(raw_protocol.getvalue(), b'{"jsonrpc":"2.0","id":1,"result":{}}\n')
        self.assertEqual(raw_rebound.getvalue(), b"")


if __name__ == "__main__":
    unittest.main()
