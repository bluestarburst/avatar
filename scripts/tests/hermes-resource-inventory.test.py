import importlib.util
import io
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("inventory", Path(__file__).parents[1] / "hermes-resource-inventory.py")
inventory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inventory)


class InventoryIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.source = Path(self.temp.name) / "source"
        self.source.mkdir()
        self.archive = Path(self.temp.name) / "release.tar.gz"
        self.files = {"LICENSE": "Root notice",
                      "skills/coder/SKILL.md": "---\nname: coder\nlicense: MIT\n---\n## Prerequisites\n- Installed CLI\n## Usage\nDo work",
                      "skills/coder/scripts/helper.py": "print('helper')",
                      "skills/coder/LICENSE": "Skill notice"}
        self.write_archive()

    def write_archive(self):
        with tarfile.open(self.archive, "w:gz") as archive:
            for path, text in self.files.items():
                data = text.encode()
                entry = tarfile.TarInfo("release/" + path)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
                if ".." not in Path(path).parts:
                    local = self.source / path
                    local.parent.mkdir(parents=True, exist_ok=True)
                    local.write_bytes(data)

    def test_hashes_resources_and_records_scoped_licenses(self):
        result = inventory.inventory(self.source, self.archive)
        self.assertEqual(result["skillCount"], 1)
        self.assertEqual(result["assetCount"], 4)
        skill = result["skills"][0]
        self.assertEqual(skill["prerequisites"], "- Installed CLI")
        self.assertEqual(skill["licenseFiles"], ["skills/coder/LICENSE"])
        self.assertEqual(skill["ancestorLicenseFiles"], ["LICENSE"])
        self.assertIn("skills/coder/scripts/helper.py", skill["assets"])
        self.assertTrue(all(len(a["sha256"]) == 64 for a in result["assets"]))

    def test_locally_modified_asset_rejected(self):
        (self.source / "skills/coder/scripts/helper.py").write_text("different")
        with self.assertRaisesRegex(ValueError, "differs from the release"):
            inventory.inventory(self.source, self.archive)

    def test_symlink_cannot_substitute_for_resource(self):
        helper = self.source / "skills/coder/scripts/helper.py"
        external = Path(self.temp.name) / "outside.py"
        external.write_text(self.files["skills/coder/scripts/helper.py"])
        helper.unlink()
        helper.symlink_to(external)
        with self.assertRaisesRegex(ValueError, "escapes source root"):
            inventory.inventory(self.source, self.archive)

    def test_traversal_archive_rejected_without_extraction(self):
        self.files["skills/../outside"] = "should not escape"
        self.write_archive()
        with self.assertRaisesRegex(ValueError, "Unsafe archive path"):
            inventory.inventory(self.source, self.archive)
        self.assertFalse((self.source / "outside").exists())


if __name__ == "__main__":
    unittest.main()
