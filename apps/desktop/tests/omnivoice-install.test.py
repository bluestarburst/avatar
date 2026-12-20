"""Public optional installer contracts; no model acquisition."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

INSTALLER = Path(__file__).resolve().parents[1] / "src-tauri/src/omnivoice_install.py"


class VoiceInstallerContracts(unittest.TestCase):
    def invoke(self, root, audio, transcript, engine="omnivoice"):
        # Missing bootstrap tools make an accidental acquisition path fail for a
        # distinct reason. Each case must first reach its own public refusal.
        return subprocess.run([sys.executable, str(INSTALLER), "--engine", engine, "--root", str(root),
            "--python", str(root / "missing-python"), "--uv", str(root / "missing-uv"),
            "--audio", str(audio), "--transcript", str(transcript)],
            env={**os.environ, "PATH": ""}, capture_output=True, text=True, timeout=10)

    def test_invalid_reference_preserves_existing_voice_without_acquiring_components(self):
        for engine in ("omnivoice", "pocket"):
          for content, text, error in [(b"", "spoken words", "25 MiB"),
                                     (b"reference", "", "words spoken")]:
            with self.subTest(engine=engine, error=error), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                previous = b'{"voice":"existing","text":"keep this"}\n'
                (root / "reference.json").write_bytes(previous)
                audio = root / "selected.wav"; audio.write_bytes(content)
                transcript = root / "selected.txt"; transcript.write_text(text)
                result = self.invoke(root, audio, transcript, engine)
                self.assertEqual(result.returncode, 1)
                progress = json.loads(result.stdout.splitlines()[-1])
                self.assertIn(error, progress["message"])
                self.assertEqual(progress["state"], "error")
                self.assertEqual(progress["model"], engine)
                self.assertEqual((root / "reference.json").read_bytes(), previous)
                self.assertFalse((root / "runtime").exists())
                self.assertFalse((root / "model").exists())

    @unittest.skipIf(os.name == "nt", "The uv wrapper fixture is a POSIX shebang script")
    @unittest.skipUnless(os.environ.get("VOICE_TEST_UV") and os.environ.get("VOICE_TEST_BOOTSTRAP"),
                         "Set real uv and an incompatible bootstrap Python for runtime qualification")
    def test_incompatible_bootstrap_is_isolated_and_failed_runtime_can_resume(self):
        # Run real uv environment creation, but stop before dependency/model
        # downloads. This covers the interpreter installed for either engine,
        # not a mock of its ABI. Existing failed environments must be retained.
        for engine in ("omnivoice", "pocket"):
            with self.subTest(engine=engine), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                uv = os.environ["VOICE_TEST_UV"]
                bootstrap = os.environ["VOICE_TEST_BOOTSTRAP"]
                subprocess.run([uv, "venv", "--python", bootstrap, str(root / "runtime")],
                               check=True, capture_output=True)
                (root / "runtime/keep.txt").write_text("failed runtime evidence")
                previous = b'{"voice":"keep my voice"}\n'
                (root / "reference.json").write_bytes(previous)
                audio = root / "selected.wav"; audio.write_bytes(b"reference")
                transcript = root / "selected.txt"; transcript.write_text("spoken words")
                wrapper = root / "uv"
                wrapper.write_text("#!" + sys.executable + "\nimport subprocess,sys\n"
                    "if sys.argv[1] == 'pip': sys.exit(42)\n"
                    "sys.exit(subprocess.call([" + repr(uv) + "] + sys.argv[1:]))\n")
                wrapper.chmod(0o700)
                result = subprocess.run([sys.executable, str(INSTALLER), "--engine", engine,
                    "--root", str(root), "--python", bootstrap, "--uv", str(wrapper),
                    "--audio", str(audio), "--transcript", str(transcript)],
                    capture_output=True, text=True, timeout=180)
                self.assertEqual(result.returncode, 1)
                version = subprocess.check_output([str(root / "runtime/bin/python"), "-c",
                    "import sys; print('%d.%d' % sys.version_info[:2])"], text=True).strip()
                self.assertEqual(version, "3.11")
                self.assertTrue(list(root.glob("runtime-incompatible-*/keep.txt")))
                self.assertEqual((root / "reference.json").read_bytes(), previous)
                self.assertIn("voice components", json.loads(result.stdout.splitlines()[-1])["message"])

    def test_live_cross_process_lock_prevents_duplicate_installer_without_rewriting_progress(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audio = root / "selected.wav"; audio.write_bytes(b"reference")
            transcript = root / "selected.txt"; transcript.write_text("spoken words")
            progress = b'{"state":"running","stage":"model","message":"Downloading"}\n'
            (root / "installation.json").write_bytes(progress)
            with (root / "installation.lock").open("a+") as owner:
                if os.name == "nt":
                    # The installer holds a one-byte msvcrt lock at offset 0.
                    import msvcrt
                    owner.seek(0)
                    msvcrt.locking(owner.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = self.invoke(root, audio, transcript)
            self.assertEqual(result.returncode, 1)
            self.assertIn("already running", json.loads(result.stdout)["message"])
            self.assertEqual((root / "installation.json").read_bytes(), progress)
            self.assertFalse((root / "runtime").exists())
            # Actual lock release, rather than the persisted running receipt,
            # permits admission. The next call reaches reference validation.
            audio.write_bytes(b"")
            resumed = self.invoke(root, audio, transcript)
            self.assertIn("25 MiB", json.loads(resumed.stdout)["message"])


if __name__ == "__main__":
    unittest.main()
