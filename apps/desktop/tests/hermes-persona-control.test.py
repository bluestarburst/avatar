"""Temporary-file fixtures only; never imports installed Hermes."""
import importlib.util
import os
from pathlib import Path
import tempfile
import stat
from unittest.mock import patch
import unittest

spec = importlib.util.spec_from_file_location('persona_fixture', Path(__file__).parents[1] / 'src-tauri/src/hermes_persona_control.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class PersonaTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.writes = []
        def writer(path, content, **kwargs):
            self.writes.append((path, content, kwargs))
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            path.chmod(kwargs["mode"])
        self.control = helper.PersonaControl(home=self.home, atomic_writer=writer)

    def test_absent_and_empty_have_distinct_revisions(self):
        absent = self.control.snapshot()
        self.assertFalse(absent['exists'])
        created = self.control.replace(content='', expected_revision=absent['revision'])
        self.assertTrue(created['exists'])
        self.assertNotEqual(absent['revision'], created['revision'])
        self.assertIsNone(created['backupRevision'])
        self.assertEqual(created['capability']['conflictScope'], 'assistant_actor')

    def test_exact_bytes_and_original_backup_preserved(self):
        original = b'\xef\xbb\xbfOriginal\r\n\xf0\x9f\x98\x80\r\n'
        self.control.path.write_bytes(original)
        snapshot = self.control.snapshot()
        result = self.control.replace(content='Next\r\n', expected_revision=snapshot['revision'])
        self.assertEqual(self.control.path.read_bytes(), b'Next\r\n')
        self.assertEqual(self.writes[0][1], original)
        self.assertEqual(self.writes[0][2], {'mode': 0o600, 'fsync_dir': True})
        self.assertEqual(result['backupRevision'], snapshot['revision'])
        self.assertEqual(self.writes[0][0].read_bytes(), original)

    def test_existing_mode_preserved_and_backup_private(self):
        self.control.path.write_bytes(b'original')
        self.control.path.chmod(0o640)
        existing = stat.S_IMODE(self.control.path.stat().st_mode)
        snapshot = self.control.snapshot()
        self.control.replace(content='replacement', expected_revision=snapshot['revision'])
        self.assertEqual(self.writes[0][2]['mode'], 0o600)
        self.assertEqual(self.writes[-1][2]['mode'], existing)
        # Windows chmod only toggles read-only, so on-disk group/other bits are POSIX-only.
        if os.name != 'nt':
            self.assertEqual(existing, 0o640)
            self.assertEqual(stat.S_IMODE(self.control.path.stat().st_mode), 0o640)
            self.assertEqual(stat.S_IMODE(self.writes[0][0].stat().st_mode), 0o600)

    def test_stale_revision_never_writes(self):
        stale = self.control.snapshot()['revision']
        self.control.path.write_text('outside edit')
        with self.assertRaises(helper.RevisionConflict):
            self.control.replace(content='replacement', expected_revision=stale)
        self.assertEqual(self.writes, [])
        self.assertEqual(self.control.path.read_text(), 'outside edit')

    def test_identical_replace_is_noop(self):
        self.control.path.write_bytes(b'exact\r\n')
        snapshot = self.control.snapshot()
        result = self.control.replace(content=snapshot['content'], expected_revision=snapshot['revision'])
        self.assertFalse(result['changed'])
        self.assertEqual(self.writes, [])

    def test_invalid_utf8_and_size_rejected_without_repair(self):
        for data in (b'\xff', b'x' * 65537):
            self.control.path.write_bytes(data)
            with self.assertRaises((UnicodeDecodeError, ValueError)):
                self.control.snapshot()
            self.assertEqual(self.control.path.read_bytes(), data)
        self.control.path.unlink()
        rev = self.control.snapshot()['revision']
        for text in ('\ud800', '😀' * 16385):
            with self.assertRaises((UnicodeEncodeError, ValueError)):
                self.control.replace(content=text, expected_revision=rev)
        self.assertEqual(self.writes, [])

    def test_backup_failure_keeps_original(self):
        self.control.path.write_bytes(b'original')
        snap = self.control.snapshot()
        def failing(path, content, **kwargs):
            raise OSError('backup failed')
        self.control.atomic_writer = failing
        with self.assertRaises(OSError):
            self.control.replace(content='new', expected_revision=snap['revision'])
        self.assertEqual(self.control.path.read_bytes(), b'original')

    def test_symlink_is_not_an_arbitrary_write_target(self):
        other = self.home / 'other'
        other.write_bytes(b'other')
        self.control.path.symlink_to(other)
        with self.assertRaises(ValueError):
            self.control.snapshot()
        self.assertEqual(other.read_bytes(), b'other')

    def test_stock_text_adapter_preserves_utf8_and_owner_options(self):
        calls = []
        def text_writer(path, content, **kwargs):
            calls.append((path, content, kwargs))
        write = helper.stock_bytes_adapter(text_writer)
        original = b'\xef\xbb\xbfPersona\r\n\xf0\x9f\x98\x80'
        write(self.control.path, original, mode=0o640, fsync_dir=True)
        self.assertEqual(calls[0][1].encode('utf-8'), original)
        self.assertEqual(calls[0][2], {'encoding': 'utf-8', 'preserve_mode': True,
                                     'create_mode': 0o640, 'mode': 0o640, 'fsync_dir': True})
        with self.assertRaises(UnicodeDecodeError):
            write(self.control.path, b'\xff', mode=0o600, fsync_dir=True)
        self.assertEqual(len(calls), 1)

    def test_stock_writer_qualification_requires_preservation_signature(self):
        source = self.home / 'files.py'
        source.write_bytes(b'# qualified fixture, never executed\n')
        def atomic_write_text(path, content, *, preserve_mode=False, create_mode=None, mode=None, fsync_dir=False):
            self.fail('qualification must not invoke writer')
        with patch.object(helper.inspect, 'getsourcefile', return_value=str(source)):
            self.assertTrue(helper.qualified_stock_writer(atomic_write_text))
        with patch.object(helper.inspect, 'getsourcefile', return_value=str(self.home / 'other.py')):
            self.assertFalse(helper.qualified_stock_writer(atomic_write_text))
        def wrong_signature(path, content, *, mode=None, fsync_dir=False):
            self.fail('qualification must not invoke writer')
        wrong_signature.__name__ = 'atomic_write_text'
        self.assertFalse(helper.qualified_stock_writer(wrong_signature))

    def test_unqualified_writer_has_no_side_effects(self):
        self.assertFalse(helper.qualified_stock_writer(self.control.atomic_writer))
        self.assertEqual(self.writes, [])

if __name__ == '__main__':
    unittest.main()
