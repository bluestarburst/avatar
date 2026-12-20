"""Fixed-home SOUL revision control. Caller serializes through Assistant's actor.

No profile/path parameters, prompt rebuilding, history mutation, or templates.
External Hermes writers do not participate in the actor's revision admission.
"""
import hashlib
import inspect
import stat
from pathlib import Path

MAX_PERSONA_BYTES = 64 * 1024
CAPABILITY = {'version': 1, 'conflictScope': 'assistant_actor', 'maxBytes': MAX_PERSONA_BYTES}


class RevisionConflict(ValueError):
    pass


def revision(exists, data):
    return 'sha256:' + hashlib.sha256((b'present\0' if exists else b'absent\0') + data).hexdigest()


def qualified_stock_writer(writer):
    """Qualify inspected stock utils.atomic_write_text without invoking it."""
    try:
        if getattr(writer, '__name__', None) != 'atomic_write_text':
            return False
        signature = inspect.signature(writer)
        if not all(key in signature.parameters for key in ('path', 'content', 'preserve_mode', 'create_mode', 'mode', 'fsync_dir')):
            return False
        origin = inspect.getsourcefile(writer)
        return bool(origin) and Path(origin).name == 'files.py'
    except (OSError, TypeError, ValueError):
        return False


class PersonaControl:
    def __init__(self, *, home, atomic_writer):
        # Home is supplied by trusted host bootstrap, never request parameters.
        self.home = Path(home)
        self.path = self.home / 'SOUL.md'
        self.backups = self.home / '.assistant-persona-backups'
        self.atomic_writer = atomic_writer

    def _read(self):
        if self.path.is_symlink():
            raise ValueError('Persona symlinks are unsupported')
        try:
            with self.path.open('rb') as source:
                data = source.read(MAX_PERSONA_BYTES + 1)
        except FileNotFoundError:
            return False, b''
        if len(data) > MAX_PERSONA_BYTES:
            raise ValueError('Persona exceeds 64 KiB')
        data.decode('utf-8', errors='strict')
        return True, data

    def snapshot(self):
        exists, data = self._read()
        return {'exists': exists, 'content': data.decode('utf-8'),
                'revision': revision(exists, data), 'capability': dict(CAPABILITY)}

    def replace(self, *, content, expected_revision):
        if not isinstance(content, str) or not isinstance(expected_revision, str):
            raise ValueError('Content and expected revision must be strings')
        replacement = content.encode('utf-8', errors='strict')
        if len(replacement) > MAX_PERSONA_BYTES:
            raise ValueError('Persona exceeds 64 KiB')
        exists, original = self._read()
        original_revision = revision(exists, original)
        if expected_revision != original_revision:
            raise RevisionConflict('Persona revision changed; read a fresh snapshot')
        if exists and original == replacement:
            return dict(self.snapshot(), changed=False, backupRevision=None)
        if self.backups.is_symlink():
            raise ValueError('Persona backup symlinks are unsupported')
        backup_revision = None
        if exists:
            backup = self.backups / (original_revision.removeprefix('sha256:') + '.soul')
            if backup.is_symlink():
                raise ValueError('Persona backup symlinks are unsupported')
            if backup.exists():
                with backup.open('rb') as source:
                    saved = source.read(MAX_PERSONA_BYTES + 1)
                if saved != original:
                    raise ValueError('Original persona backup conflicts')
            else:
                self.atomic_writer(backup, original, mode=0o600, fsync_dir=True)
            backup_revision = original_revision
        # This catches an observed outside edit; it is not cross-process CAS.
        now_exists, now_data = self._read()
        if revision(now_exists, now_data) != expected_revision:
            raise RevisionConflict('Persona changed before replacement')
        mode = stat.S_IMODE(self.path.stat().st_mode) if exists else 0o600
        self.atomic_writer(self.path, replacement, mode=mode, fsync_dir=True)
        return {'exists': True, 'content': content, 'revision': revision(True, replacement),
                'changed': True, 'backupRevision': backup_revision, 'capability': dict(CAPABILITY)}


def stock_bytes_adapter(text_writer):
    """Preserve exact strict UTF-8 content plus stock mode/owner handling."""
    def write(path, content, *, mode, fsync_dir):
        text = content.decode('utf-8', errors='strict')
        return text_writer(path, text, encoding='utf-8', preserve_mode=True,
                           create_mode=mode, mode=mode, fsync_dir=fsync_dir)
    return write
