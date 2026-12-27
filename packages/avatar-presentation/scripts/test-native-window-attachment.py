"""Run the macOS window-support contract against actual CoreGraphics metadata.

Creates two temporary, noninteractive native windows for less than a second.
Requires the macOS Swift compiler; does not request Accessibility or capture pixels.
"""
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

if platform.system() != "Darwin":
    raise SystemExit("This native contract requires macOS.")
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="assistant-native-window-support-") as directory:
    temporary = Path(directory)
    shutil.copyfile(root / "tests/native-window-attachment.swift", temporary / "main.swift")
    executable = temporary / "window-support-contract"
    subprocess.run(["swiftc", "-target", f"{platform.machine()}-apple-macosx14.0",
                    str(root / "native/AvatarOverlayController.swift"),
                    str(root / "native/AvatarGeometryDebug.swift"),
                    str(root / "native/AvatarGuidancePlacement.swift"),
                    str(root / "native/AvatarGuidanceTarget.swift"),
                    str(temporary / "main.swift"), "-o", str(executable)], check=True, timeout=60)
    subprocess.run([str(executable)], check=True, timeout=30)
