"""Exercise the native presentation admission contract without computer input."""
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

if platform.system() != "Darwin":
    raise SystemExit("Native guidance requires macOS.")
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="avatar-guidance-contract-") as directory:
    temporary = Path(directory)
    shutil.copyfile(root / "tests/guidance-placement.swift", temporary / "main.swift")
    executable = temporary / "guidance-contract"
    subprocess.run(["swiftc", "-swift-version", "6", "-target", f"{platform.machine()}-apple-macosx14.0",
        str(root / "native/AvatarGuidancePlacement.swift"), str(temporary / "main.swift"), "-o", str(executable)], check=True, timeout=60)
    subprocess.run([str(executable)], check=True, timeout=30)
