"""Exercise the actual AppKit controller and FFI, without screen capture/input.

Creates a temporary noninteractive overlay. The installed Hermes registry test
owns lease persistence; this checks its distinct native presentation boundary.
"""
from pathlib import Path
import os
import platform
import shutil
import subprocess
import tempfile

if platform.system() != "Darwin":
    raise SystemExit("This native presentation contract requires macOS.")
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="avatar-native-human-control-") as directory:
    temporary = Path(directory)
    shutil.copyfile(root / "tests/native-human-control.swift", temporary / "main.swift")
    executable = temporary / "human-control"
    subprocess.run(["swiftc", "-target", f"{platform.machine()}-apple-macosx14.0",
                    *[str(root / "native" / name) for name in [
                        "AvatarOverlayController.swift", "AvatarOverlayBridge.swift",
                        "AvatarGeometryDebug.swift", "AvatarGuidancePlacement.swift",
                        "AvatarGuidanceTarget.swift"]],
                    str(temporary / "main.swift"), "-o", str(executable)], check=True, timeout=60)
    subprocess.run([str(executable)], env={**os.environ, "ASSISTANT_AVATAR_GUIDANCE_VERSION": "1"}, check=True, timeout=30)
