import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

path = Path(__file__).parents[1] / 'src-tauri/src/hermes_companion.py'
spec = importlib.util.spec_from_file_location('companion_epoch', path)
companion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(companion)


class Store:
    """Hermes' session store as the rotation uses it: one canonical Bot Chat and its lineage."""

    def __init__(self, canonical):
        self.canonical = canonical
        self.archived = []
        self.closed = False
        store = self
        self.sessions = types.SimpleNamespace(
            get_by_title=lambda title: (types.SimpleNamespace(session_id=store.canonical)
                                        if title == 'Bot Chat' and store.canonical else None),
            set_archived=lambda sid, archived: (store.archived.append(sid), setattr(store, 'canonical', None)))
        self.lineage = types.SimpleNamespace(tip=lambda sid: f'{sid}-tip', lineage=lambda tip: (tip[:-4], tip))

    def close(self):
        self.closed = True


class CompanionSessionEpochTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        (self.home / 'state.db').write_bytes(b'')
        self.store = Store('old-chat')
        modules = {
            'persistence_assembly': types.SimpleNamespace(open_persistence=lambda scope: self.store,
                                                          profile_scope=lambda home: home),
            'utils': types.SimpleNamespace(atomic_json_write=lambda target, value, **_: Path(target).write_text(json.dumps(value))),
        }
        for name, module in modules.items():
            self.addCleanup(sys.modules.pop, name, None)
            sys.modules[name] = module

    def test_retires_the_canonical_chat_once_and_lists_its_whole_lineage(self):
        self.assertEqual(companion.companion_session_epoch(self.home), 0)
        companion.rotate_companion_session(self.home)
        self.assertEqual(self.store.archived, ['old-chat'])
        self.assertTrue(self.store.closed)
        marker = json.loads((self.home / companion.COMPANION_SESSION_EPOCH_FILE).read_text())
        self.assertEqual(marker, {'epoch': companion.COMPANION_SESSION_EPOCH, 'retiredSessionIds': ['old-chat', 'old-chat-tip']})
        self.assertEqual(companion.companion_session_epoch(self.home), companion.COMPANION_SESSION_EPOCH)

    def test_a_later_epoch_keeps_what_earlier_epochs_retired(self):
        companion.rotate_companion_session(self.home)
        self.store.canonical = 'second-chat'
        companion.rotate_companion_session(self.home)
        marker = json.loads((self.home / companion.COMPANION_SESSION_EPOCH_FILE).read_text())
        self.assertEqual(marker['retiredSessionIds'], ['old-chat', 'old-chat-tip', 'second-chat', 'second-chat-tip'])

    def test_a_profile_without_a_bot_chat_only_records_the_epoch(self):
        self.store.canonical = None
        companion.rotate_companion_session(self.home)
        self.assertEqual(self.store.archived, [])
        self.assertEqual(companion.companion_session_epoch(self.home), companion.COMPANION_SESSION_EPOCH)


if __name__ == '__main__':
    unittest.main()
