"""Build an owned macOS window for opt-in Hermes capture and harmless-click E2E tests."""
import argparse
from pathlib import Path
import platform
import plistlib
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output-app', type=Path, required=True)
parser.add_argument('--receipt', type=Path, help='Optional independent native state readback for guided tests')
args = parser.parse_args()
if platform.system() != 'Darwin' or platform.machine() not in {'arm64', 'x86_64'}:
    parser.error('This native fixture requires macOS on arm64 or x86_64.')
app = args.output_app.resolve()
if app.suffix != '.app' or app.exists():
    parser.error('Choose a new .app output path; existing artifacts are preserved.')
if args.receipt and (args.receipt.exists() or not args.receipt.resolve().parent.is_dir()):
    parser.error('Choose a fresh receipt path with an existing parent directory.')
source = Path(__file__).resolve().parents[1] / 'experiments/avatar-feasibility/tests/cua-verification-fixture.swift'
contents = app / 'Contents'
macos = contents / 'MacOS'
macos.mkdir(parents=True)
executable = 'AssistantCUAFixture'
with (contents / 'Info.plist').open('wb') as stream:
    plistlib.dump({'CFBundleExecutable': executable, 'CFBundleName': 'Assistant CUA Fixture',
                  'CFBundleIdentifier': 'app.openrtc.avatar.cua-verification',
                  'CFBundlePackageType': 'APPL', 'CFBundleVersion': '1',
                  'CFBundleShortVersionString': '1.0', 'LSMinimumSystemVersion': '12.0',
                  'NSHighResolutionCapable': True, 'LSUIElement': False,
                  **({'AvatarFixtureReceiptPath': str(args.receipt.resolve())} if args.receipt else {})}, stream)
# Do not inherit the compiler SDK's minimum OS, which may exceed the host OS.
subprocess.run(['swiftc', '-target', f'{platform.machine()}-apple-macos12.0',
                str(source), '-o', str(macos / executable)], check=True)
subprocess.run(['codesign', '--force', '--sign', '-', str(app)], check=True)
subprocess.run(['codesign', '--verify', '--strict', str(app)], check=True)
print(app)
