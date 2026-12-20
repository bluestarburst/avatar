"""Pocket reference embedding cache and its no-fallback contract, without loading any model."""
import hashlib
from pathlib import Path
import importlib.util
import tempfile
import unittest

PROVIDER = Path(__file__).resolve().parents[1] / "src-tauri/src/omnivoice_provider.py"


def load_provider():
    spec = importlib.util.spec_from_file_location("omnivoice_provider_under_test", PROVIDER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # top level imports no model runtime
    return module


class FakePocket:
    """Stands in for TTSModel: records every prompt computation and cache read."""

    def __init__(self, cloning=True):
        self.has_voice_cloning = cloning
        self.computed = []
        self.loaded = []

    def get_state_for_audio_prompt(self, source):
        path = Path(source)
        if path.suffix == ".safetensors":
            if path.name == "alba.safetensors":
                self.loaded.append(path.name)
                return "cached:alba.safetensors"  # packaged preset; the file itself is not needed here
            if path.read_bytes() == b"corrupt":
                raise ValueError("bad safetensors")
            self.loaded.append(path.name)
            return f"cached:{path.name}"
        self.computed.append(path.name)
        return f"computed:{path.name}"


def write_save(state, path):
    Path(path).write_bytes(b"embedding:" + state.encode())


class PocketEmbeddingCache(unittest.TestCase):
    def setUp(self):
        self.provider = load_provider()
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.wav = b"RIFF-reference-one"
        (self.root / "reference.wav").write_bytes(self.wav)

    def tearDown(self):
        self.directory.cleanup()

    def manifest(self, **changes):
        value = {"engine": "pocket", "language": "english", "voiceMode": "clone",
                 "modelRevision": "rev-a", "wavFile": "reference.wav",
                 "wavSha256": hashlib.sha256(self.wav).hexdigest(), "text": "spoken words"}
        value.update(changes)
        return value

    def cache_files(self):
        return sorted(p.name for p in (self.root / "embeddings").glob("*.safetensors"))

    def test_first_request_computes_and_second_request_reuses_the_saved_embedding(self):
        model = FakePocket()
        first = self.provider.pocket_prompt(model, self.manifest(), self.root, "english", save=write_save)
        self.assertEqual(model.computed, ["reference.wav"])
        self.assertEqual(len(self.cache_files()), 1)
        second_model = FakePocket()
        second = self.provider.pocket_prompt(second_model, self.manifest(), self.root, "english", save=write_save)
        self.assertTrue(first.startswith("computed:"))
        self.assertTrue(second.startswith("cached:"))
        self.assertEqual(second_model.computed, [])

    def test_key_covers_reference_digest_revision_language_and_preprocessing_version(self):
        base = self.provider.embedding_key(self.manifest(), "english")
        self.assertEqual(base, self.provider.embedding_key(self.manifest(), "english"))
        self.assertNotEqual(base, self.provider.embedding_key(self.manifest(wavSha256="0" * 64), "english"))
        self.assertNotEqual(base, self.provider.embedding_key(self.manifest(modelRevision="rev-b"), "english"))
        self.assertNotEqual(base, self.provider.embedding_key(self.manifest(), "other-language"))
        original = self.provider.PREPROCESS_VERSION
        self.provider.PREPROCESS_VERSION = original + 1
        try:
            bumped = self.provider.embedding_key(self.manifest(), "english")
        finally:
            self.provider.PREPROCESS_VERSION = original
        self.assertNotEqual(base, bumped)

    def test_changed_reference_misses_and_prunes_the_old_embedding(self):
        self.provider.pocket_prompt(FakePocket(), self.manifest(), self.root, "english", save=write_save)
        old = self.cache_files()
        (self.root / "reference.wav").write_bytes(b"RIFF-reference-two")
        changed = self.manifest(wavSha256=hashlib.sha256(b"RIFF-reference-two").hexdigest())
        model = FakePocket()
        self.provider.pocket_prompt(model, changed, self.root, "english", save=write_save)
        self.assertEqual(model.computed, ["reference.wav"])
        self.assertEqual(len(self.cache_files()), 1)
        self.assertNotEqual(self.cache_files(), old)

    def test_corrupt_cache_entry_is_removed_and_recomputed(self):
        self.provider.pocket_prompt(FakePocket(), self.manifest(), self.root, "english", save=write_save)
        (cache,) = (self.root / "embeddings").glob("*.safetensors")
        cache.write_bytes(b"corrupt")
        model = FakePocket()
        state = self.provider.pocket_prompt(model, self.manifest(), self.root, "english", save=write_save)
        self.assertTrue(state.startswith("computed:"))
        self.assertEqual(model.computed, ["reference.wav"])
        self.assertNotEqual(cache.read_bytes(), b"corrupt")

    def test_failed_save_still_serves_the_request_and_leaves_no_partial_file(self):
        def failing_save(state, path):
            Path(path).write_bytes(b"half")
            raise OSError("disk full")
        state = self.provider.pocket_prompt(FakePocket(), self.manifest(), self.root, "english", save=failing_save)
        self.assertTrue(state.startswith("computed:"))
        self.assertEqual(list((self.root / "embeddings").glob("*")), [])

    def test_clone_without_cloning_weights_never_falls_back_to_the_preset(self):
        model = FakePocket(cloning=False)
        with self.assertRaises(RuntimeError):
            self.provider.pocket_prompt(model, self.manifest(), self.root, "english", save=write_save)
        self.assertEqual(model.computed, [])
        self.assertEqual(model.loaded, [])
        self.assertFalse((self.root / "embeddings").exists())

    def test_preset_manifest_uses_only_the_packaged_embedding(self):
        model = FakePocket(cloning=False)
        state = self.provider.pocket_prompt(model, self.manifest(voiceMode="preset", voice="Alba"), self.root,
                                            "english", save=write_save)
        self.assertEqual(state, "cached:alba.safetensors")
        self.assertEqual(model.computed, [])
        self.assertEqual(self.provider.pocket_preset_path(self.root, "english"),
                         self.root / "model/languages/english/embeddings/alba.safetensors")
        self.assertFalse((self.root / "embeddings").exists())

    def test_changed_reference_bytes_are_rejected_before_any_embedding_is_computed(self):
        (self.root / "reference.wav").write_bytes(b"tampered")
        model = FakePocket()
        with self.assertRaises(ValueError):
            self.provider.pocket_prompt(model, self.manifest(), self.root, "english", save=write_save)
        self.assertEqual(model.computed, [])

    def test_only_the_english_engine_is_accepted(self):
        self.assertEqual(self.provider.POCKET_LANGUAGES, frozenset({"english"}))


if __name__ == "__main__":
    unittest.main()
