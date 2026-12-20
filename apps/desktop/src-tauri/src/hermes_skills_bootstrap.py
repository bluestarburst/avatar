"""Initialize a managed profile through Hermes' own bundled-skill synchronizer.

The standalone ACP entrypoint does not run the CLI's startup synchronization.
Compose one offline package source; never copy files into a user's skill tree
ourselves or run separate synchronizers against one manifest. Hermes owns user
edits/deletions, external skills and opt-outs. The native owner supplies the
licensed resource package on stdin and a release-specific source-cache path.
"""

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import tempfile

from hermes_constants import get_bundled_skills_dir
from tools import skills_sync

MAX_SOURCE_BYTES = 64 * 1024 * 1024
MAX_SOURCE_FILES = 4096


def compose_source(bundle: dict, target: Path) -> Path:
    """Package assets only. Profile mutation is exclusively sync_skills below."""
    if bundle.get("schema") != 1 or not isinstance(bundle.get("files"), dict):
        raise ValueError("Unsupported Assistant resource package")
    source = get_bundled_skills_dir(Path(skills_sync.__file__).resolve().parent.parent / "skills")
    if not target.is_absolute() or target.resolve() == source.resolve() or target.resolve() in source.resolve().parents:
        raise ValueError("Combined package must use a separate absolute cache path")
    files = {}
    modes = {}
    size = 0
    for path in sorted(source.rglob("*")):
        if "__pycache__" in path.parts or path.suffix == ".pyc":
            continue
        if path.is_symlink():
            raise ValueError("Symlinks are not allowed in the bundled source package")
        if path.is_file():
            size += path.stat().st_size
            if size > MAX_SOURCE_BYTES or len(files) >= MAX_SOURCE_FILES:
                raise ValueError("Hermes skill source package exceeds its size limit")
            name = path.relative_to(source).as_posix()
            files[name] = path.read_bytes()
            modes[name] = 0o644 | (path.stat().st_mode & 0o111)
    if not any(name.endswith("/SKILL.md") for name in files):
        raise ValueError("Hermes release is missing its bundled skill assets")
    for name, content in bundle["files"].items():
        relative = PurePosixPath(name)
        if relative.is_absolute() or ".." in relative.parts or "\\" in name or str(relative) != name:
            raise ValueError("Invalid packaged resource path")
        if not name.startswith("external-agent-resources/") or not isinstance(content, str):
            raise ValueError("Invalid packaged resource")
        if name in files:
            raise ValueError("Resource package would replace a Hermes source asset")
        data = content.encode()
        if hashlib.sha256(data).hexdigest() != bundle.get("sha256", {}).get(name):
            raise ValueError("Resource package checksum mismatch")
        size += len(data)
        if size > MAX_SOURCE_BYTES or len(files) >= MAX_SOURCE_FILES:
            raise ValueError("Combined skill package exceeds its size limit")
        files[name] = data
        modes[name] = 0o644

    # A content digest covers the entire combined source, including source
    # updates under the same executable path. It is not a user-skill manifest.
    digest = hashlib.sha256()
    for name, data in sorted(files.items()):
        digest.update(name.encode() + b"\0" + hashlib.sha256(data).digest())
        digest.update(bytes([modes[name] & 0o111]))
    expected = digest.hexdigest()
    marker = target / ".assistant-package-digest"
    if target.is_symlink():
        raise ValueError("Combined skill package cannot be a symlink")
    if marker.is_file() and marker.read_text() == expected:
        cached = list(target.rglob("*"))
        if (not any(path.is_symlink() for path in cached)
                and sum(path.is_file() for path in cached) == len(files) + 1
                and all((target / name).is_file()
                        and (target / name).stat().st_size == len(data)
                        and (target / name).stat().st_mode & 0o111 == modes[name] & 0o111
                        and (target / name).read_bytes() == data for name, data in files.items())):
            return target
    target.parent.mkdir(parents=True, exist_ok=True)
    staged = Path(tempfile.mkdtemp(prefix=".skills-package-", dir=target.parent))
    try:
        for name, data in files.items():
            dest = staged / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            dest.chmod(modes[name])
        (staged / marker.name).write_text(expected)
        # A changed source never mutates a live package in place. Each native
        # release/bundle has its own path; only this serialized initializer
        # replaces a stale cache before its associated runtime is launched.
        if target.exists():
            shutil.rmtree(target)
        staged.replace(target)
    finally:
        if staged.exists():
            shutil.rmtree(staged)
    return target


def main() -> None:
    payload = sys.stdin.buffer.read(1024 * 1024 + 1)
    if len(payload) > 1024 * 1024:
        raise ValueError("Assistant resource package is too large")
    if payload:
        target = Path(os.environ["ASSISTANT_BUNDLED_SKILLS_DIR"])
        combined = compose_source(json.loads(payload), target)
        os.environ["HERMES_BUNDLED_SKILLS"] = str(combined)
        # Older adapters registered each managed release as an external skill
        # source. After an update Hermes correctly refuses those name collisions.
        # Retire only those registrations; Hermes' synchronizer below owns the
        # active local copies and preserves user edits, deletions and opt-outs.
        from hermes_cli.config import load_config, save_config
        directories = (load_config().get("skills") or {}).get("external_dirs") or []
        releases = target.parent.parent.parent / "releases"
        retained = []
        for directory in directories:
            try:
                parts = Path(directory).expanduser().absolute().relative_to(releases).parts
            except (ValueError, TypeError):
                parts = ()
            if not (len(parts) == 3 and parts[1].startswith("hermes-agent-") and parts[2] == "skills"):
                retained.append(directory)
        if retained != directories:
            save_config({"skills": {"external_dirs": retained}}, merge_existing=True)
    result = skills_sync.sync_skills(quiet=True)
    if not isinstance(result, dict) or not isinstance(result.get("total_bundled"), int):
        raise RuntimeError("Unsupported Hermes bundled-skill sync result")
    if result["total_bundled"] == 0:
        raise RuntimeError("Hermes release is missing its bundled skill assets")


if __name__ == "__main__":
    main()
