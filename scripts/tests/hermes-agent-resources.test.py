import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
BOOTSTRAP = ROOT / "apps/desktop/src-tauri/src/hermes_skills_bootstrap.py"
PACKAGE = ROOT / "apps/desktop/src-tauri/src/hermes_agent_resources.json"


class ResourceCompositionTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.source = self.root / "official/skills"
        (self.source / "native").mkdir(parents=True)
        self.official_skill = self.source / "native/SKILL.md"
        self.official_skill.write_text("---\nname: native\n---\nNative skill\n")
        self.target = self.root / "cache/combined"
        self.bundle = json.loads(PACKAGE.read_text(encoding="utf-8"))
        sync = types.ModuleType("tools.skills_sync")
        sync.__file__ = str(self.root / "official/tools/skills_sync.py")
        self.sync = sync.sync_skills = Mock(return_value={"total_bundled": 4})
        tools = types.ModuleType("tools")
        tools.skills_sync = sync
        constants = types.ModuleType("hermes_constants")
        constants.get_bundled_skills_dir = lambda default: self.source
        spec = importlib.util.spec_from_file_location("bootstrap", BOOTSTRAP)
        self.bootstrap = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {"tools": tools, "tools.skills_sync": sync, "hermes_constants": constants}):
            spec.loader.exec_module(self.bootstrap)

    def test_profile_sync_runs_once_against_the_complete_source(self):
        sentinel = self.root / "profile/skills/user/SKILL.md"
        sentinel.parent.mkdir(parents=True)
        sentinel.write_text("User skill sentinel")
        config = types.ModuleType("hermes_cli.config")
        config.load_config = lambda: {}
        config.save_config = Mock()
        with patch.dict(sys.modules, {"hermes_cli.config": config}), patch.dict(os.environ, {"ASSISTANT_BUNDLED_SKILLS_DIR": str(self.target)}):
            with patch.object(sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(json.dumps(self.bundle).encode()))):
                self.bootstrap.main()
            self.assertEqual(os.environ["HERMES_BUNDLED_SKILLS"], str(self.target))
        self.sync.assert_called_once_with(quiet=True)
        self.assertEqual((self.target / "native/SKILL.md").read_bytes(), self.official_skill.read_bytes())
        self.assertEqual(sentinel.read_text(), "User skill sentinel")
        for name, content in self.bundle["files"].items():
            self.assertEqual((self.target / name).read_text(encoding="utf-8"), content)
        self.assertFalse((self.source / "external-agent-resources").exists())

    def test_source_update_and_cache_damage_are_repaired(self):
        self.bootstrap.compose_source(self.bundle, self.target)
        cached = self.target / "native/SKILL.md"
        cached.write_text("cache damage")
        self.bootstrap.compose_source(self.bundle, self.target)
        self.assertEqual(cached.read_bytes(), self.official_skill.read_bytes())
        self.official_skill.write_text("---\nname: native\n---\nUpdated upstream skill\n")
        self.bootstrap.compose_source(self.bundle, self.target)
        self.assertEqual(cached.read_bytes(), self.official_skill.read_bytes())
        (self.target / next(iter(self.bundle["files"]))).unlink()
        self.bootstrap.compose_source(self.bundle, self.target)
        self.assertTrue((self.target / next(iter(self.bundle["files"]))).is_file())

    @unittest.skipIf(os.name == "nt", "Windows does not expose POSIX executable bits")
    def test_official_helper_executable_bits_are_preserved(self):
        helper = self.source / "native/helper.sh"
        helper.write_text("#!/bin/sh\nexit 0\n")
        helper.chmod(0o755)
        self.bootstrap.compose_source(self.bundle, self.target)
        cached = self.target / "native/helper.sh"
        self.assertEqual(cached.stat().st_mode & 0o111, 0o111)
        helper.chmod(0o644)
        self.bootstrap.compose_source(self.bundle, self.target)
        self.assertEqual(cached.stat().st_mode & 0o111, 0)

    def test_unsafe_resource_is_rejected_before_replacing_a_good_package(self):
        self.bootstrap.compose_source(self.bundle, self.target)
        marker = (self.target / ".assistant-package-digest").read_text()
        for name in ("../escaped", "/absolute", "external-agent-resources/../native/SKILL.md", "external-agent-resources\\bad"):
            bundle = {"schema": 1, "files": {name: "bad"}, "sha256": {name: hashlib.sha256(b"bad").hexdigest()}}
            with self.assertRaises(ValueError):
                self.bootstrap.compose_source(bundle, self.target)
        self.assertEqual((self.target / ".assistant-package-digest").read_text(), marker)
        self.assertFalse((self.root / "escaped").exists())

    def test_corrupt_payload_and_source_symlinks_fail_closed(self):
        name = next(iter(self.bundle["files"]))
        self.bundle["files"][name] += "corruption"
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.bootstrap.compose_source(self.bundle, self.target)
        self.bundle = json.loads(PACKAGE.read_text(encoding="utf-8"))
        (self.source / "link").symlink_to(self.official_skill)
        with self.assertRaisesRegex(ValueError, "Symlinks"):
            self.bootstrap.compose_source(self.bundle, self.target)
        self.assertFalse(self.target.exists())

    def test_source_cannot_be_used_as_the_cache_destination(self):
        with self.assertRaisesRegex(ValueError, "separate absolute"):
            self.bootstrap.compose_source(self.bundle, self.source)
        self.assertTrue(self.official_skill.exists())


if __name__ == "__main__":
    unittest.main()
