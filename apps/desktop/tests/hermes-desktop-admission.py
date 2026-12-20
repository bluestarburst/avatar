"""Installed Hermes registry boundary, without OS input or inference.

The ACP transport is controlled here; the separate Rust owner test proves
ownership/cancellation. This checks registration, scope and stock approvals.
"""
import asyncio
import contextlib
import copy
import importlib.util
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

source = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(source))
home = tempfile.TemporaryDirectory(prefix='hermes-desktop-admission-')
os.environ['HERMES_HOME'] = home.name
os.environ['ASSISTANT_HERMES_ROOT'] = home.name
os.environ['ASSISTANT_DESKTOP_ADMISSION_VERSION'] = '1'
from tools.computer_use import tool
from tools.computer_use.backend import ActionResult
from tools import computer_use_tool as shim
from tools.registry import registry

spec = importlib.util.spec_from_file_location('desktop_lifecycle', Path(__file__).parents[1] / 'src-tauri/src/hermes_acp_lifecycle.py')
life = importlib.util.module_from_spec(spec)
spec.loader.exec_module(life)
original = shim.handle_computer_use


class AdmissionRegistry(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        shim.handle_computer_use = tool.handle_computer_use = original
        life._DESKTOP_ADMISSION_STATUS = 0
        self.requests = []
        self.busy = False
        self.bad_finish = False
        self.unresolved = None
        test = self
        class Connection:
            async def ext_method(self, method, params):
                test.assertEqual(method, 'assistant/desktop/admission')
                test.requests.append(dict(params))
                if params['operation'] == 'begin':
                    if test.busy:
                        raise RuntimeError('Desktop is busy; no action was dispatched')
                    return {'version': 1, 'permit': 'native-issued-permit'}
                if params['operation'] == 'finish':
                    if test.bad_finish:
                        raise RuntimeError('Lost finish acknowledgement')
                    test.assertEqual(params['permit'], 'native-issued-permit')
                    return {'version': 1, 'released': True}
                return {'version': 1, 'observed': True, 'unresolved': test.unresolved}
        self.scope = {'server': SimpleNamespace(_conn=Connection()), 'sid': 'stable-acp',
            'agent': SimpleNamespace(session_id='actual-db-head'), 'request_id': 'actual-run', 'loop': asyncio.get_running_loop()}

    async def call(self, args, sid='actual-db-head', scoped=True):
        token = life._SCOPE.set(self.scope if scoped else None)
        try:
            return await asyncio.to_thread(registry.dispatch, 'computer_use', args, session_id=sid)
        finally:
            life._SCOPE.reset(token)

    async def test_registered_tool_preserves_native_admission_and_stock_approval_boundary(self):
        self.assertTrue(life.install_desktop_admission())
        # The actual stock approval stage returns a denial. A backend would be
        # a bug: this test never starts cua-driver or grants mouse/keyboard input.
        with patch.object(tool, '_request_approval', return_value=json.dumps({'error': 'denied by user', 'action': 'click'})) as approval, \
             patch.object(tool, '_backend_for_call', side_effect=AssertionError('Denied input reached the backend')) as backend:
            result = json.loads(await self.call({'action': 'click', 'element': 1}))
            self.assertEqual(result['error'], 'denied by user')
            self.assertEqual([request['operation'] for request in self.requests], ['begin', 'finish'])
            self.assertTrue(all(request['sessionId'] == 'stable-acp' and request['requestId'] == 'actual-run' for request in self.requests))
            approval.assert_called_once()
            self.busy = True
            result = json.loads(await self.call({'action': 'click', 'element': 1}))
            self.assertEqual(result['code'], 'desktop_admission_refused')
            self.assertFalse(result['dispatched'])
            approval.assert_called_once()
            for scoped, sid in [(False, 'actual-db-head'), (True, 'forged-session')]:
                result = json.loads(await self.call({'action': 'click', 'element': 1}, scoped=scoped, sid=sid))
                self.assertEqual(result['code'], 'desktop_execution_unowned')
            backend.assert_not_called()
            # Stock Hermes compaction can rotate the DB head inside one ACP
            # turn. Only that owned agent can supply the new internal identity.
            self.scope['agent'].session_id = 'compacted-db-head'
            self.busy = False
            result = json.loads(await self.call({'action': 'click', 'element': 1}, sid='compacted-db-head'))
            self.assertEqual(result['error'], 'denied by user')
            self.assertEqual(approval.call_count, 2)
            self.assertEqual(self.requests[-1]['sessionId'], 'stable-acp')
            backend.assert_not_called()

        # Cancellation in stock approval happened before driver dispatch.
        # Retire that exact claim while preserving the original cancellation;
        # a missing native acknowledgement still must not permit a retry.
        for lost_finish in [False, True]:
            with self.subTest(cancelled_approval=True, lost_finish=lost_finish):
                self.bad_finish = lost_finish
                self.requests.clear()
                with patch.object(tool, '_request_approval', side_effect=asyncio.CancelledError('Approval cancelled')) as approval, \
                     patch.object(tool, '_backend_for_call', side_effect=AssertionError('Cancelled approval reached the backend')) as backend:
                    with self.assertRaises(asyncio.CancelledError):
                        await self.call({'action': 'click', 'element': 1}, sid='compacted-db-head')
                    approval.assert_called_once()
                    backend.assert_not_called()
                self.assertEqual([request['operation'] for request in self.requests], ['begin', 'finish'],
                                 'Undispatched cancellation stranded the desktop claim')
                self.assertEqual(self.requests[-1]['permit'], 'native-issued-permit')

    async def test_unsupported_runtime_refuses_before_any_rpc_or_driver_call(self):
        with patch.dict(life.DESKTOP_ADMISSION_PINS, {'tool': '0' * 64}):
            self.assertFalse(life.install_desktop_admission())
        with patch.object(tool, '_request_approval', side_effect=AssertionError('Unsupported dispatch reached approval')):
            result = json.loads(await self.call({'action': 'click', 'element': 1}))
        self.assertEqual(result['code'], 'desktop_admission_unsupported')
        self.assertEqual(self.requests, [])

    async def test_exact_window_focus_receipt_does_not_request_repeated_input(self):
        self.assertTrue(life.install_desktop_admission())
        # Driver effect schema from the native live run. Only the backend is
        # controlled: actual stock dispatch, result shaping and approvals run.
        native = {'pid': 42, 'window_id': 71, 'target_selected': True, 'process_activated': True,
            'exact_window_effect': {'focused': True, 'frontmost_ordinary': True,
                'target_visible_ordinary': True, 'verified': True},
            'observed': {'front_process_matches_target': True, 'focused_window_id': 71,
                'frontmost_ordinary_window_id': 71, 'frontmost_pid': 42, 'workspace_frontmost_pid': 42}}
        cases = [(None, None, True)]
        for section, key, value in [('exact_window_effect', 'verified', False),
                ('observed', 'focused_window_id', 72), ('observed', 'frontmost_pid', 43),
                ('observed', 'workspace_frontmost_pid', 42.0), (None, 'target_selected', False),
                (None, 'pid', 0)]:
            cases.append(((section, key), value, False))
        for change, value, confirmed in cases:
            with self.subTest(change=change):
                meta = copy.deepcopy(native)
                if change:
                    section, key = change
                    (meta[section] if section else meta)[key] = value
                backend = SimpleNamespace(focus_app=lambda app, raise_window=False:
                    ActionResult(True, 'focus_app', code='bring_to_front_exact_window_verified', meta=meta))
                with patch.object(tool, '_request_approval', return_value=None), \
                     patch.object(tool, '_backend_for_call', side_effect=lambda sid: contextlib.nullcontext(backend)):
                    result = json.loads(await self.call({'action': 'focus_app', 'app': 'Disposable fixture'}))
                self.assertEqual(result['verdict']['decision'] == 'done', confirmed)
                self.assertEqual([r['operation'] for r in self.requests[-2:]], ['begin', 'finish'])

    async def test_stock_human_takeover_persists_and_stale_release_cannot_enable_input(self):
        # The producer and consumer are actual Hermes implementations. Only
        # ACP transport and downstream input are controlled; no lease receipt
        # or success result is supplied by the fixture.
        from tools.bot_desktop import lease, runtime
        self.assertTrue(life.install_desktop_admission())
        held = life.desktop_control('takeover')
        self.assertEqual(held['holder'], lease.HUMAN)
        self.assertTrue(held['owned'])
        identity = Path(home.name) / 'runtime/avatar-desktop-controller.key'
        viewer = identity.read_text()
        specialist = Path(home.name) / 'profiles/assistant-researcher'
        specialist.mkdir(parents=True, exist_ok=True)
        try:
            # A new process must see the same persisted authority, not an
            # in-memory flag inside this registry test.
            readback = await asyncio.to_thread(subprocess.run,
                [sys.executable, '-c',
                 Path(life.__file__).read_text() + '\nprint(json.dumps(desktop_control("read")))'],
                cwd=source, env=dict(os.environ), capture_output=True, text=True,
                timeout=10)
            self.assertEqual(readback.returncode, 0, readback.stderr)
            visible = json.loads(readback.stdout)
            self.assertEqual(visible['holder'], 'human')
            self.assertTrue(visible['owned'])
            self.assertNotIn(viewer, readback.stdout, 'Public status must not leak the release capability')
            self.assertEqual(identity.stat().st_mode & 0o777, 0o600)
            with patch.object(runtime, 'ensure_started_for_tool',
                              side_effect=AssertionError('Human-held screen started a backend')), \
                 patch.object(tool, '_request_approval',
                              side_effect=AssertionError('Human-held screen reached input approval')) as approval, \
                 patch.object(tool, '_backend_for_call',
                              side_effect=AssertionError('Human-held screen dispatched input')) as backend:
                for profile in [home.name, str(specialist)]:
                    with patch.dict(os.environ, {'HERMES_HOME': profile}):
                        for args in [
                            {'action': 'capture', 'app': 'Disposable fixture'},
                            {'action': 'click', 'element': 1},
                            {'action': 'type', 'text': 'Person-owned field'},
                        ]:
                            with self.subTest(profile=profile, action=args['action']):
                                self.requests.clear()
                                result = json.loads(await self.call(args))
                                self.assertEqual(result['code'], 'human_has_control')
                                self.assertEqual(self.requests, [], 'Human control must refuse before requesting input admission')
                lease.release('stale-controller')
                self.assertTrue(lease.human_holds(), 'A stale controller cannot hand control back')
                result = json.loads(await self.call({'action': 'click', 'element': 1}))
                self.assertEqual(result['code'], 'human_has_control')
                approval.assert_not_called()
                backend.assert_not_called()
            # A restarted controller can hand back even after the task/session
            # that prompted takeover has ended. The producer uses only Hermes.
            handback = await asyncio.to_thread(subprocess.run,
                [sys.executable, '-c', Path(life.__file__).read_text() + '\nprint(json.dumps(desktop_control("handback")))'],
                cwd=source, env=dict(os.environ), capture_output=True, text=True, timeout=10)
            self.assertEqual(handback.returncode, 0, handback.stderr)
            returned = json.loads(handback.stdout)
            self.assertEqual(returned['holder'], lease.AGENT)
            self.assertEqual(lease.get().holder, lease.AGENT)
            self.assertNotIn(viewer, handback.stdout)
            # Return to the ordinary stock approval path, without approving
            # input. Resuming is not permission to bypass the user's decision.
            with patch.object(runtime, 'ensure_started_for_tool', return_value=None), \
                 patch.object(tool, '_request_approval',
                              return_value=json.dumps({'error': 'denied after hand-back'})) as approval, \
                 patch.object(tool, '_backend_for_call',
                              side_effect=AssertionError('Hand-back bypassed stock approval')) as backend:
                result = json.loads(await self.call({'action': 'click', 'element': 1}))
                self.assertEqual(result['error'], 'denied after hand-back')
                approval.assert_called_once()
                backend.assert_not_called()
        finally:
            lease.release(viewer)

    async def test_controller_identity_corruption_and_foreign_owner_fail_closed(self):
        from tools.bot_desktop import lease
        with tempfile.TemporaryDirectory(prefix='avatar-controller-') as disposable, \
             patch.dict(os.environ, {'ASSISTANT_HERMES_ROOT': disposable}):
            key = Path(disposable) / 'runtime/avatar-desktop-controller.key'
            self.assertEqual(life.desktop_control('read')['holder'], 'agent')
            self.assertFalse(key.exists(), 'A read cannot manufacture a release capability')
            with patch.dict(life.DESKTOP_ADMISSION_PINS, {'lease': '0' * 64}):
                self.assertFalse(life.desktop_control('takeover')['supported'])
                self.assertFalse(key.exists(), 'Unqualified management must not mutate the native lease')
            receipt = life.desktop_control('takeover')
            viewer = key.read_text()
            self.assertNotIn(viewer, json.dumps(receipt))
            for damage in ['truncated', 'public', 'symlink']:
                with self.subTest(damage=damage):
                    key.unlink()
                    if damage == 'symlink':
                        target = Path(disposable) / 'foreign-key'
                        target.write_text(viewer)
                        target.chmod(0o600)
                        key.symlink_to(target)
                    else:
                        key.write_text(viewer if damage == 'public' else 'broken')
                        key.chmod(0o644 if damage == 'public' else 0o600)
                    with self.assertRaises((ValueError, OSError)):
                        life.desktop_control('handback')
                    self.assertEqual(lease.get(profile_key=disposable).holder, 'human')
                    self.assertTrue(key.exists(), 'Corrupt identity is inspectable rather than regenerated')
            key.unlink(); key.write_text(viewer); key.chmod(0o600)
            lease.acquire('other-human-controller', profile_key=disposable)
            result = life.desktop_control('handback')
            self.assertEqual(result['holder'], 'human')
            self.assertFalse(result['owned'])
            self.assertEqual(lease.get(profile_key=disposable).viewer_id, 'other-human-controller')

    async def test_shared_takeover_after_approval_and_capture_refuses_input_and_frame_persistence(self):
        from tools.bot_desktop import lease, runtime
        self.assertTrue(life.install_desktop_admission())
        specialist = Path(home.name) / 'profiles/assistant-coder'
        specialist.mkdir(parents=True, exist_ok=True)
        for stage in ['approval', 'capture', 'capture_handback', 'capture_after']:
            action = {'approval': 'click', 'capture': 'capture', 'capture_handback': 'capture', 'capture_after': 'focus_app'}[stage]
            with self.subTest(stage=stage):
                backend = tool._NoopBackend()
                captured = backend.capture
                def capture(**kwargs):
                    lease.acquire('boundary-controller', profile_key=home.name)
                    if stage == 'capture_handback':
                        lease.release('boundary-controller', profile_key=home.name)
                    return captured(**kwargs)
                backend.capture = capture
                @contextlib.contextmanager
                def backend_call(session_id=''):
                    yield backend
                def approve(*args):
                    if stage == 'approval':
                        lease.acquire('boundary-controller', profile_key=home.name)
                    return None
                try:
                    self.requests.clear()
                    with patch.dict(os.environ, {'HERMES_HOME': str(specialist)}), \
                         patch.object(runtime, 'ensure_started_for_tool', return_value=None), \
                         patch.object(tool, '_request_approval', side_effect=approve), \
                         patch.object(tool, '_backend_for_call', side_effect=backend_call), \
                         patch.object(tool, '_capture_response', return_value='private captured frame') as persist:
                        result = json.loads(await self.call({'action': action, 'element': 1,
                                                           'app': 'Disposable fixture', 'capture_after': stage == 'capture_after'}))
                    self.assertFalse(result['ok'])
                    self.assertNotIn('private captured frame', json.dumps(result))
                    persist.assert_not_called()
                    if action == 'click':
                        self.assertEqual(backend.calls, [], 'Takeover during approval must refuse before OS input')
                        self.assertEqual(result['code'], 'human_has_control')
                        self.assertFalse(result['dispatched'])
                    self.assertEqual([request['operation'] for request in self.requests],
                                     ['begin', 'finish'] if action == 'click' else ['observe'] if action == 'capture' else ['begin'])
                    if stage == 'capture_after':
                        self.assertEqual(result['code'], 'desktop_outcome_unknown')
                        self.assertTrue(result['dispatched'])
                        self.assertEqual([name for name, _ in backend.calls], ['focus_app', 'capture'])
                finally:
                    lease.release('boundary-controller', profile_key=home.name)

    async def test_uncertain_completion_never_retries_stock_input(self):
        self.assertTrue(life.install_desktop_admission())
        self.bad_finish = True
        with patch.object(tool, '_request_approval', return_value=json.dumps({'error': 'denied by user', 'action': 'click'})) as approval:
            result = json.loads(await self.call({'action': 'click', 'element': 1}))
        self.assertEqual(result['code'], 'desktop_completion_unknown')
        self.assertEqual(json.loads(result['evidence'])['error'], 'denied by user')
        approval.assert_called_once()
        self.assertEqual([request['operation'] for request in self.requests], ['begin', 'finish'])

    async def test_stock_driver_unknown_outcome_keeps_claim_and_allows_readonly_observation(self):
        from tools.bot_desktop import lease
        self.assertTrue(life.install_desktop_admission())
        calls = []
        backend = SimpleNamespace(wait=lambda seconds: ActionResult(True, 'wait'))
        with patch.object(tool, '_request_approval', return_value=None), \
             patch.object(tool, '_backend_for_call', side_effect=lambda sid: contextlib.nullcontext(backend)):
            for outcome in [ActionResult(False, 'focus_app', code='timeout_outcome_unknown'),
                            ActionResult(False, 'focus_app', message='cua-driver error: connection lost')]:
                with self.subTest(outcome=outcome):
                    backend.focus_app = lambda app, raise_window=False: (calls.append(app) or outcome)
                    self.requests.clear()
                    result = json.loads(await self.call({'action': 'focus_app', 'app': 'Disposable fixture'}))
                    self.assertEqual(result['code'], 'desktop_outcome_unknown')
                    self.assertFalse(json.loads(result['evidence'])['ok'])
                    self.assertEqual([request['operation'] for request in self.requests], ['begin'])
            def cancelled_focus(app, raise_window=False):
                calls.append(app)
                raise asyncio.CancelledError('Driver return lost')
            backend.focus_app = cancelled_focus
            self.requests.clear()
            with self.assertRaises(asyncio.CancelledError):
                await self.call({'action': 'focus_app', 'app': 'Disposable fixture'})
            self.assertEqual([request['operation'] for request in self.requests], ['begin'],
                             'A dispatched cancellation cannot license another input')
            specialist = Path(home.name) / 'profiles/assistant-coder'
            specialist.mkdir(parents=True, exist_ok=True)
            def takeover_during_focus(app, raise_window=False):
                calls.append(app)
                lease.acquire('during-call-controller', profile_key=home.name)
                return ActionResult(True, 'focus_app', message='private-after-takeover')
            backend.focus_app = takeover_during_focus
            self.requests.clear()
            try:
                with patch.dict(os.environ, {'HERMES_HOME': str(specialist)}):
                    result = json.loads(await self.call({'action': 'focus_app', 'app': 'Disposable fixture'}))
                self.assertEqual(result['code'], 'desktop_outcome_unknown')
                self.assertNotIn('private-after-takeover', json.dumps(result), 'Takeover retires returned screen evidence')
                self.assertEqual([request['operation'] for request in self.requests], ['begin'],
                                 'A takeover race must not release possibly completed input')
            finally:
                lease.release('during-call-controller', profile_key=home.name)
            # This transport fixture checks projection of the native receipt,
            # not persistence (owned by the Rust storage/reopen regression).
            self.unresolved = {'state': 'unknown_after_restart', 'profileId': 'default',
                'sessionId': 'prior-session', 'runId': 'prior-run'}
            result = json.loads(await self.call({'action': 'wait', 'seconds': 0}))
            self.assertTrue(result['ok'])
            self.assertEqual(result['desktopAdmission']['state'], 'unknown_after_restart')
            self.assertEqual(result['desktopAdmission']['runId'], 'prior-run')
        self.assertEqual(calls, ['Disposable fixture'] * 4)
        self.assertEqual([request['operation'] for request in self.requests], ['begin', 'observe'])


try:
    unittest.main()
finally:
    home.cleanup()
