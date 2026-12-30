"""Optional voice acquisition only; Hermes remains the TTS/tool owner.

The native setup owner supplies bootstrap Python and bundled uv. Speech uses
its own qualified Python 3.11 environment, independent of Hermes. No PATH,
developer tools, system Python, Homebrew or separately installed ffmpeg is used.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

REVISION = "c5fdb5ccb189668d56333f77ba2629f4cd7535f4"
ENGINE = "omnivoice"
PACKAGES = {"omnivoice": "0.2.1", "torch": "2.8.0", "torchaudio": "2.8.0",
            "transformers": "5.3.0", "imageio-ffmpeg": "0.6.0", "soundfile": "0.14.0"}


def atomic_json(path, value):
    fd, temporary = tempfile.mkstemp(prefix=".voice-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def progress(root, stage, message, state="running"):
    value = {"model": ENGINE, "version": 1, "installed": state == "complete", "stage": stage, "state": state, "message": message}
    atomic_json(root / "installation.json", value)
    print(json.dumps(value), flush=True)


CUDA_BUILD = "cu128"
CUDA_INDEX = "https://download.pytorch.org/whl/" + CUDA_BUILD


def cuda_wanted():
    """PyPI's Windows torch is CPU-only; OmniVoice on an NVIDIA host needs the CUDA build."""
    if os.name != "nt" or ENGINE != "omnivoice":
        return False
    smi = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "nvidia-smi.exe"
    try:
        return smi.is_file() and subprocess.run([str(smi), "-L"], stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=15, creationflags=0x08000000).stdout.strip().startswith(b"GPU")
    except (OSError, subprocess.SubprocessError):
        return False


def installed(python, torch_build=""):
    if not python.is_file():
        return False
    # Pins name public versions; a CUDA wheel adds a local label (2.8.0+cu128).
    probe = ("import importlib.metadata as m,json,sys; pins=json.loads(sys.argv[1]); "
             "assert all(m.version(k).split('+')[0]==v for k,v in pins.items()); "
             "assert not sys.argv[2] or m.version('torch').endswith('+'+sys.argv[2])")
    return subprocess.run([str(python), "-c", probe, json.dumps(PACKAGES), torch_build],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


NEEDS_ACCESS = 3


def pocket_assets(root, preset=False):
    """Acquire only the qualified English weights and tokenizer; never run inference.
    `preset` (the built-in voice) skips the gated cloning weights entirely."""
    import yaml
    import pocket_tts
    from huggingface_hub import hf_hub_download, get_token
    from huggingface_hub.errors import GatedRepoError
    model_dir = root / "model"
    model_dir.mkdir(exist_ok=True)
    revision = "983151f13aaeab1b13c1e5e3c2c383d49a9edf3f"
    voice_mode = "clone"
    weights = None
    if not preset:
        try:
            weights = hf_hub_download("kyutai/pocket-tts", "languages/english/model.safetensors",
                revision=revision, local_dir=str(model_dir), token=get_token() or False)
        except GatedRepoError:
            raise SystemExit(NEEDS_ACCESS)  # Never swap the person's voice for the built-in one.
    if weights is None:
        voice_mode = "preset"
        revision = "e7205b6ee50e654a5ea19f0e9df2b0813b05e921"
        weights = hf_hub_download("kyutai/pocket-tts-without-voice-cloning", "languages/english/model.safetensors",
            revision=revision, local_dir=str(model_dir), token=False)
    tokenizer = hf_hub_download("kyutai/pocket-tts-without-voice-cloning", "languages/english/tokenizer.json",
        revision="00eac05ed3d16bdc3f6b5d598874019c34a89214", local_dir=str(model_dir), token=False)
    config = yaml.safe_load((Path(pocket_tts.__file__).parent / "config/english.yaml").read_text(encoding="utf-8"))
    config["weights_path"] = weights
    config["weights_path_without_voice_cloning"] = None
    config["flow_lm"]["lookup_table"]["tokenizer_path"] = tokenizer
    temporary = model_dir / "config.yaml.tmp"
    temporary.write_text(yaml.safe_dump(config), encoding="utf-8"); os.replace(temporary, model_dir / "config.yaml")
    if voice_mode == "preset":
        hf_hub_download("kyutai/pocket-tts-without-voice-cloning", "languages/english/embeddings/alba.safetensors",
            revision="4e1e0a3e611c51c0b4ed8174fc10f32a54644303", local_dir=str(model_dir), token=False)
    atomic_json(root / "pocket-model.json", {"revision": revision, "voiceMode": voice_mode})


def acquire(args):
    root = args.root.resolve()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(root, 0o700)
    if args.builtin:
        if args.engine != "pocket":
            raise ValueError("OmniVoice speaks with a reference clip. Choose one first.")
        audio, text = None, ""
    else:
        if args.audio is None or args.transcript is None:
            raise ValueError("Choose a reference audio file and the words spoken in it.")
        audio = args.audio.resolve(strict=True)
        text = args.transcript.read_text(encoding="utf-8").strip()
        if not audio.is_file() or not 0 < audio.stat().st_size <= 25 * 1024 * 1024:
            raise ValueError("Choose a reference audio file under 25 MiB.")
        if not text or len(text) > 10_000:
            raise ValueError("Provide the words spoken in the reference clip, under 10,000 characters.")
    python = root / ("runtime/Scripts/python.exe" if os.name == "nt" else "runtime/bin/python")
    torch_build = CUDA_BUILD if cuda_wanted() else ""
    if not installed(python, torch_build):
        if shutil.disk_usage(root).free < 8 * 1024 ** 3:
            raise ValueError("Free at least 8 GiB of storage, then retry voice setup.")
        progress(root, "runtime", "Downloading voice components")
        with (root / "installation.log").open("ab") as log:
            compatible = python.is_file() and subprocess.run([str(python), "-c",
                "import sys; assert sys.version_info[:2] == (3, 11)"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
            if not compatible:
                runtime = root / "runtime"
                if runtime.exists():
                    # Retain evidence from interrupted/incompatible acquisition;
                    # models, references and the Hermes environment stay intact.
                    backup = Path(tempfile.mkdtemp(prefix="runtime-incompatible-", dir=root))
                    backup.rmdir()
                    runtime.rename(backup)
                try:
                    subprocess.run([str(args.uv), "venv", "--no-config", "--managed-python",
                        "--python", "3.11", str(runtime)], check=True, stdout=log, stderr=log,
                        env={**os.environ, "UV_PYTHON_INSTALL_DIR": str(root / "python")})
                except subprocess.CalledProcessError as error:
                    raise ValueError("Could not download the speech Python runtime. Check your connection and retry.") from error
            if torch_build:
                # Only the torch pair comes from the PyTorch index; their pure-Python
                # dependencies still resolve from PyPI in the pinned install below,
                # which keeps the already-satisfying CUDA build.
                try:
                    subprocess.run([str(args.uv), "pip", "install", "--only-binary=:all:", "--no-deps",
                                    "--python", str(python), "--index-url", CUDA_INDEX,
                                    *[f"{k}=={PACKAGES[k]}+{torch_build}" for k in ("torch", "torchaudio")]],
                                   check=True, stdout=log, stderr=log)
                except subprocess.CalledProcessError:
                    torch_build = ""  # Speech still works on the CPU; a later setup retries the GPU build.
            try:
                subprocess.run([str(args.uv), "pip", "install", "--only-binary=:all:",
                                "--python", str(python), *[f"{k}=={v}" for k, v in PACKAGES.items()]],
                               check=True, stdout=log, stderr=log)
            except subprocess.CalledProcessError as error:
                raise ValueError("Could not install voice components. Retry to resume the download.") from error
        if not installed(python, torch_build):
            raise RuntimeError("Voice components could not be verified. Retry setup.")
    if args.builtin:
        progress(root, "model", "Downloading Pocket TTS English voice")
        with (root / "installation.log").open("ab") as log:
            subprocess.run([str(python), __file__, "--prepare-pocket-model", "--preset", str(root)],
                           check=True, stdout=log, stderr=log)
        model = json.loads((root / "pocket-model.json").read_text(encoding="utf-8"))
        atomic_json(root / "reference.json", {"engine": "pocket", "voice": "Built-in voice", "voiceMode": "preset",
            "text": "", "wavSha256": "", "modelRevision": model["revision"]})
        progress(root, "installed", "Pocket TTS installed with the built-in voice. Playback uses the CPU.", "complete")
        return
    progress(root, "reference", "Preparing your voice reference")
    # Immutable references plus one atomic manifest keep an existing voice usable
    # if conversion fails or the app exits before setup finishes.
    original_hash = hashlib.sha256(audio.read_bytes()).hexdigest()
    wave = root / f"reference-{original_hash}.wav"
    convert = "import imageio_ffmpeg,subprocess,sys; subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(),'-hide_banner','-loglevel','error','-y','-i',sys.argv[1],'-ac','1','-ar','24000',sys.argv[2]],check=True)"
    fd, temporary = tempfile.mkstemp(prefix=".reference-", suffix=".wav", dir=root)
    os.close(fd)
    try:
        with (root / "installation.log").open("ab") as log:
            subprocess.run([str(python), "-c", convert, str(audio), temporary],
                           check=True, stdout=log, stderr=log)
        import wave as wav
        with wav.open(temporary) as clip:
            if clip.getnchannels() != 1 or clip.getframerate() != 24000 or not 24000 <= clip.getnframes() <= 120 * 24000:
                raise ValueError("Choose a speech reference between 1 and 120 seconds long.")
        os.replace(temporary, wave)
    finally:
        Path(temporary).unlink(missing_ok=True)
    if args.engine == "pocket":
        progress(root, "model", "Downloading Pocket TTS English voice")
        with (root / "installation.log").open("ab") as log:
            prepared = subprocess.run([str(python), __file__, "--prepare-pocket-model", str(root)],
                                      stdout=log, stderr=log)
        if prepared.returncode == NEEDS_ACCESS:
            raise ValueError("Hugging Face keeps Pocket's voice cloning files behind a free sign-up. Accept the terms at "
                             "huggingface.co/kyutai/pocket-tts, sign in with a read token on this computer "
                             "(hf auth login), then retry. Your current voice is unchanged.")
        prepared.check_returncode()
        model = json.loads((root / "pocket-model.json").read_text(encoding="utf-8"))
        atomic_json(root / "reference.json", {"engine": "pocket", "voice": args.voice_name,
            "voiceMode": model["voiceMode"], "text": text, "originalSha256": original_hash,
            "wavSha256": hashlib.sha256(wave.read_bytes()).hexdigest(), "wavFile": wave.name,
            "modelRevision": model["revision"]})
        progress(root, "installed", "Pocket TTS installed with your voice reference. Playback uses the CPU.", "complete")
        return
    try:
        previous_reference = json.loads((root / "reference.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous_reference = {}
    reuse_model = (root / "model/model.safetensors").is_file() and previous_reference.get("modelRevision") == REVISION
    progress(root, "model", "Using installed OmniVoice model" if reuse_model else "Downloading OmniVoice model")
    if not (root / "model/model.safetensors").is_file() and shutil.disk_usage(root).free < 8 * 1024 ** 3:
        raise ValueError("Free at least 8 GiB of storage, then retry voice setup.")
    download = "from huggingface_hub import snapshot_download; import sys; snapshot_download('k2-fsa/OmniVoice',revision=sys.argv[2],local_dir=sys.argv[1],token=False,allow_patterns=['*.json','*.safetensors','*.jinja','audio_tokenizer/*'])"
    if not reuse_model:
        with (root / "installation.log").open("ab") as log:
            subprocess.run([str(python), "-c", download, str(root / "model"), REVISION],
                           check=True, stdout=log, stderr=log)
    if not (root / "model/model.safetensors").is_file():
        raise RuntimeError("The voice model download is incomplete. Retry setup.")
    atomic_json(root / "reference.json", {"voice": args.voice_name, "text": text,
                "originalSha256": original_hash, "wavSha256": hashlib.sha256(wave.read_bytes()).hexdigest(),
                "wavFile": wave.name, "modelRevision": REVISION})
    progress(root, "installed", "Voice installed. Playback will prepare it when needed.", "complete")


def main():
    global PACKAGES, ENGINE
    if "--prepare-pocket-model" in sys.argv:
        pocket_assets(Path(sys.argv[-1]), preset="--preset" in sys.argv); return
    parser = argparse.ArgumentParser()
    for name in ("root", "python", "uv"):
        parser.add_argument("--" + name, required=True, type=Path)
    for name in ("audio", "transcript"):
        parser.add_argument("--" + name, type=Path)
    parser.add_argument("--builtin", action="store_true", help="Pocket TTS's built-in voice; no reference clip")
    parser.add_argument("--voice-name", default="Custom voice")
    parser.add_argument("--engine", choices=["omnivoice", "pocket"], default="omnivoice")
    args = parser.parse_args()
    ENGINE = args.engine
    if ENGINE == "pocket":
        # pocket-tts 3.3.0 accepts any later tokenizers, but calls a method that 1.0 removed.
        PACKAGES = {"pocket-tts": "3.3.0", "tokenizers": "0.23.3", "torch": "2.8.0", "torchaudio": "2.8.0", "imageio-ffmpeg": "0.6.0", "soundfile": "0.14.0"}
    # A crashed UI must not permit a second installer to mutate the same runtime
    # while its original native child is still downloading. The OS releases the
    # lock on actual process exit; a receipt alone is never a live-owner check.
    args.root.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = (args.root / "installation.lock").open("a+")
    try:
        if os.name == "nt":
            import msvcrt
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as error:
                raise BlockingIOError("installation lock is held") from error
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(json.dumps({"version": 1, "installed": False, "stage": "runtime", "state": "error",
                          "message": "Voice setup is already running. Wait for it to finish."}), flush=True)
        raise SystemExit(1)
    try:
        acquire(args)
    except Exception as error:
        # Detailed dependency logs stay local; never include the transcript in progress.
        message = str(error) if isinstance(error, ValueError) else "Voice setup did not finish. Check your connection and retry."
        if args.root.is_dir():
            progress(args.root, "error", message, "error")
        print(message, file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
