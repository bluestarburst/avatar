"""Developer CLI for the optional installer embedded in the native app.

End users use Settings -> Local voice. This retains the development reference
command without a second installer or a separately installed ffmpeg.
"""
import argparse
from pathlib import Path
import shutil
import subprocess


def main():
    parser = argparse.ArgumentParser()
    for name in ("python", "root", "audio", "transcript"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--uv", type=Path)
    args = parser.parse_args()
    uv = args.uv or shutil.which("uv")
    if not uv:
        parser.error("Supply --uv with the bundled uv executable, or use Assistant Settings.")
    source = Path(__file__).resolve().parents[1] / "apps/desktop/src-tauri/src"
    args.root.mkdir(parents=True, exist_ok=True, mode=0o700)
    for name in ("omnivoice_provider.py", "hermes_tts.py", "omnivoice_install.py"):
        shutil.copyfile(source / name, args.root / name)
    subprocess.run([str(args.python), str(args.root / "omnivoice_install.py"), "--python", str(args.python),
                    "--uv", str(uv), "--root", str(args.root), "--audio", str(args.audio),
                    "--transcript", str(args.transcript)], check=True)


if __name__ == "__main__":
    main()
