"""Pre-activation recovery using Hermes' native backup and SQLite checks.

Run only after Assistant's native retirement fence has stopped managed owners.
This adapter does not restore state automatically: a later restore must fence
all writers and explicitly reconcile work performed since the snapshot.
"""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import zipfile


def snapshot(archive):
    from hermes_cli.backup import run_backup, verify_sqlite_integrity
    archive = Path(archive)
    if not archive.is_absolute() or archive.exists():
        raise ValueError('Recovery archive must be a fresh absolute path')
    archive.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Native backups can include provider credentials. Never send their logs,
    # paths, or contents to the WebView or updater progress events.
    previous_umask = os.umask(0o077)
    try:
        with open(os.devnull, 'w') as logs, contextlib.redirect_stdout(logs):
            complete = run_backup(SimpleNamespace(output=str(archive), keep=0))
        if not complete or not archive.is_file():
            raise RuntimeError('Native recovery backup is incomplete')
        if os.name != 'nt':
            archive.chmod(0o600)
        schemas = {}
        with zipfile.ZipFile(archive) as bundle, tempfile.TemporaryDirectory(prefix='avatar-backup-check-') as temporary:
            if bundle.testzip() is not None:
                raise RuntimeError('Native recovery archive integrity failed')
            for member in bundle.namelist():
                if not member.endswith('.db'):
                    continue
                # Read the archived image, not the live database. Hermes owns
                # the WAL-safe page copy and integrity policy.
                copied = Path(temporary) / 'database.db'
                with bundle.open(member) as source, copied.open('wb') as destination:
                    shutil.copyfileobj(source, destination)
                if not verify_sqlite_integrity(copied)['valid']:
                    raise RuntimeError('A recovery database failed native integrity checks')
                with contextlib.closing(sqlite3.connect(copied.as_uri() + '?mode=ro', uri=True)) as database:
                    schema = database.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').fetchall()
                    schemas[member] = {
                        'userVersion': database.execute('PRAGMA user_version').fetchone()[0],
                        'schemaSha256': hashlib.sha256(json.dumps(schema, separators=(',', ':')).encode()).hexdigest(),
                    }
        # Windows FlushFileBuffers requires write access even when the archive
        # has already been written and this handle only hashes and syncs it.
        with archive.open('r+b') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            os.fsync(stream.fileno())
        if os.name != 'nt':
            directory = os.open(archive.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        return {'status': 'ok', 'archive': str(archive), 'sha256': digest,
                'size': archive.stat().st_size, 'databaseSchemas': schemas}
    finally:
        os.umask(previous_umask)


if __name__ == '__main__':
    try:
        print(json.dumps(snapshot(sys.argv[1]), separators=(',', ':')))
    except Exception:
        # Native exceptions may contain credentials or private archive members.
        print('Hermes recovery backup could not be verified.', file=sys.stderr)
        sys.exit(1)
