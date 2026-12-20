"""Qualify the real native AX target/marker owner with its own disposable app.

No Hermes admission, VRM rendering, OS input or permissions are supplied here.
The fixture changes only its own AppKit views; the production target owner must
observe those changes itself. This is not combined guidance qualification.
"""
from pathlib import Path
import argparse
import os
import platform
import plistlib
import shutil
import signal
import subprocess
import tempfile

if platform.system() != "Darwin":
    raise SystemExit("Native target qualification requires macOS and existing AX access.")
root = Path(__file__).resolve().parents[1]
def build(temporary: Path):
    shutil.copyfile(root / "tests/native-guidance-target.swift", temporary / "main.swift")
    # AppKit must register the fixture as a normal application before another
    # process can inspect its AX windows. A bare Swift executable can draw a
    # WindowServer window while exposing an empty application AX tree.
    app = temporary / "Avatar Guidance Target Fixture.app"
    contents = app / "Contents"
    macos = contents / "MacOS"
    macos.mkdir(parents=True)
    executable = temporary / "guidance-observer"
    fixture_executable = macos / "guidance-target"
    with (contents / "Info.plist").open("wb") as stream:
        plistlib.dump({"CFBundleExecutable": fixture_executable.name,
                       "CFBundleIdentifier": "app.openrtc.assistant.guidance-target-fixture",
                       "CFBundleName": "Avatar Guidance Target Fixture",
                       "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
                       "LSMinimumSystemVersion": "14.0",
                       "NSHighResolutionCapable": True, "LSUIElement": False}, stream)
    subprocess.run(["swiftc", "-target", f"{platform.machine()}-apple-macosx14.0",
                    str(root / "native/AvatarGuidanceTarget.swift"),
                    str(temporary / "main.swift"), "-o", str(executable)],
                   check=True, timeout=60)
    # The observer is an accessory process, not a second instance of the
    # fixture's bundle identity. Only the foreign fixture registers that app.
    shutil.copy2(executable, fixture_executable)
    subprocess.run(["codesign", "--force", "--sign", "-", str(app)], check=True)
    subprocess.run(["codesign", "--verify", "--strict", str(app)], check=True)
    return app, executable


def observe(temporary: Path, live=False):
    executable = temporary / "guidance-observer"
    process = subprocess.Popen([str(executable), "--observe-live" if live else "--observe", str(temporary)],
                               start_new_session=True)
    try:
        if process.wait(timeout=45 if live else 30) != 0:
            raise SystemExit("Native target qualification failed; no passing receipt produced.")
    finally:
        # This process group belongs solely to this fixture; never match app names.
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass


parser = argparse.ArgumentParser(description=__doc__)
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--prepare", type=Path, help="Build a new persistent owned fixture for native foreground setup")
mode.add_argument("--observe-live", type=Path, help="Start observation before CUA focus, then wait for exact focus-ready.json; no OS input")
options = parser.parse_args()
if options.prepare:
    temporary = options.prepare
    if not temporary.is_absolute():
        parser.error("--prepare requires an absolute new directory")
    temporary.mkdir(parents=True, exist_ok=False)
    app, executable = build(temporary)
    print(f"Prepared fixture: {app}\nObserver: {executable}")
elif options.observe_live:
    temporary = options.observe_live
    if not temporary.is_absolute():
        parser.error("--observe-live requires an absolute prepared directory")
    observe(temporary, live=True)
else:
    with tempfile.TemporaryDirectory(prefix="avatar-native-target-") as directory:
        temporary = Path(directory)
        build(temporary)
        observe(temporary)
