"""Gate activation of an Assistant-managed Hermes release on safe SQLite.

Hermes owns the runtime repair and rollback logic. This wrapper only invokes
that version's repair API and verifies the installed interpreter afterward.
"""

from pathlib import Path
import os
import subprocess
import sys

import hermes_bootstrap
from hermes_cli.sqlite_runtime import probe_sqlite_runtime

# The Hermes release this adapter is verified against. Equal to
# HERMES_NATIVE_QUALIFIED_VERSION in hermes_backend.rs.
HERMES_RELEASE = '1.0.0'


def prepare_native_runtime(source: Path) -> int:
    """Let the qualified native PM prepare its pinned runtime and tool closure."""
    from pm import all_packages, ensure, is_installed, sync_venv
    from pm.environments import selected_venv
    from pm.registry import tool_roots
    from hermes_cli.config import load_config_readonly

    for name in tool_roots(all_packages()):
        if not is_installed(name):
            ensure(name, explicit=True)
    # These extras support the two existing adapter protocols, not agent
    # features. Feature dependencies remain opt-in through Hermes' own ledger.
    extras = ['acp', 'web']
    config = load_config_readonly()
    if ('computer_use' in config.get('platform_toolsets', {}).get('acp', [])
            and 'computer_use' not in config.get('agent', {}).get('disabled_toolsets', [])):
        extras.append('computer-use')
    sync_venv(extras, explicit=True)
    python = selected_venv(source) / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
    runtime = probe_sqlite_runtime(python)
    if runtime is None or runtime.wal_reset_vulnerable:
        # Native repair preserves the recorded graph and validates its new
        # generation; do not enter the retired legacy uv updater.
        sync_venv(explicit=True, repair=True)
        python = selected_venv(source) / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
        runtime = probe_sqlite_runtime(python)
    if runtime is None or runtime.wal_reset_vulnerable:
        print('Hermes native runtime did not pass its SQLite check.', file=sys.stderr)
        return 1
    print(f'Hermes native SQLite runtime ready: {runtime.sqlite_version_string}')
    return 0


def main() -> int:
    if len(sys.argv) not in {3, 5}:
        print("Hermes runtime check needs a release source and uv executable.", file=sys.stderr)
        return 2
    source = Path(sys.argv[1]).resolve()
    uv = Path(sys.argv[2]).resolve()
    python = source / "venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    if not (source / "pyproject.toml").is_file() or not python.is_file() or not uv.is_file():
        print("Hermes release runtime is incomplete.", file=sys.stderr)
        return 2

    # Assistant's ordinary uv sync prefers managed Python through this older
    # setting. Hermes' repair sets UV_MANAGED_PYTHON itself, and current uv
    # rejects both controls together.
    os.environ.pop("UV_PYTHON_PREFERENCE", None)

    if len(sys.argv) == 5:
        version, commit = sys.argv[3:]
        if version != HERMES_RELEASE or len(commit) != 40 or any(c not in '0123456789abcdef' for c in commit):
            print('Hermes native release identity is unsupported.', file=sys.stderr)
            return 2
        # Official source archives have no .git provenance. Use Hermes' own
        # packager stamp with the admitted release identity; runtime and adapter
        # qualification follow before the candidate can activate.
        stamp_env = os.environ.copy()
        # A downloaded archive may sit inside an application's Git checkout.
        # That checkout is not Hermes provenance.
        stamp_env['GIT_CEILING_DIRECTORIES'] = str(source.parent)
        stamp_env['HERMES_DESKTOP_VARIANT'] = 'bootstrap'
        stamp_env.pop('HERMES_BUILD_COMMIT', None)
        stamp_env.pop('HERMES_PAYLOAD_TAG', None)
        stamped = subprocess.run(
            [sys.executable, str(source / 'scripts/write_install_stamp.py'),
             '--output', str(source / 'install-stamp.json'), '--base-version', version,
             '--distance', '0', '--commit', commit, '--branch', '', '--source', 'build',
             '--update-mechanism', 'external', '--runtime-dir', str(source / '.hermes-runtime')],
            cwd=source, env=stamp_env, check=False, timeout=30)
        if stamped.returncode != 0:
            print('Hermes native release identity could not be prepared.', file=sys.stderr)
            return 1

        # Only the native release ships hermes_cli.version_info; the standard
        # qualified release (0.21.5) does not, so never import it there.
        from hermes_cli.version_info import get_version_info
        if get_version_info().base_version == HERMES_RELEASE:
            return prepare_native_runtime(source)

    from hermes_cli.managed_uv import ensure_uv, repair_vulnerable_runtime

    before = probe_sqlite_runtime(python)
    if before is None:
        print("Hermes SQLite runtime probe failed.", file=sys.stderr)
        return 2
    if before.wal_reset_vulnerable:
        result = repair_vulnerable_runtime(str(uv), project_root=source, venv_dir=source / "venv")
        after_first = probe_sqlite_runtime(python)
        if after_first is None or after_first.wal_reset_vulnerable:
            # A bundled uv can outlive its embedded Python catalog. Hermes'
            # managed uv refresh path is the supported fallback for that case.
            managed_uv = ensure_uv()
            if managed_uv:
                result = repair_vulnerable_runtime(
                    str(managed_uv), project_root=source, venv_dir=source / "venv")
        if result.status not in {"safe", "repaired"}:
            print(f"Hermes SQLite runtime repair: {result.status}: {result.detail}", file=sys.stderr)

        # Hermes' generic repair syncs [all]; Assistant also opts into the
        # separate computer-use extra. Restore that extra on the new venv.
        after_repair = probe_sqlite_runtime(python)
        if after_repair is not None and not after_repair.wal_reset_vulnerable:
            environment = os.environ.copy()
            environment["UV_PROJECT_ENVIRONMENT"] = str(source / "venv")
            synced = subprocess.run(
                [str(uv), "sync", "--locked", "--extra", "all", "--extra", "computer-use",
                 "--python", str(python)],
                cwd=source, env=environment, check=False, timeout=600)
            if synced.returncode != 0:
                print("Hermes computer-use dependencies could not be restored.", file=sys.stderr)
                return 1

    after = probe_sqlite_runtime(python)
    if after is None or after.wal_reset_vulnerable:
        print("Hermes release still links a SQLite runtime with the WAL reset bug.", file=sys.stderr)
        return 1
    print(f"Hermes SQLite runtime ready: {after.sqlite_version_string}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
