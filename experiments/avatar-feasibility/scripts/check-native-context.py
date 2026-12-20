"""Read-only ARM64 macOS context-input audit; never builds or launches."""
from pathlib import Path
import hashlib
import json
import struct
import subprocess
from urllib.parse import urlparse

root = Path(__file__).resolve().parents[3]
shell = root / "experiments/avatar-feasibility/native/derivative-shell"
config = json.loads((shell / "tauri.conf.json").read_text())
subprocess.run(["python3", str(Path(__file__).with_name("check-native-permissions.py"))], check=True)
assert config["identifier"] == "app.openrtc.assistant.avatar"
assert config["bundle"]["active"] is False
assert "updater" not in config.get("plugins", {})
assert config["app"]["macOSPrivateApi"] is True
assert config["app"]["security"]["capabilities"] == ["avatar-main"]
assert [w["label"] for w in config["app"]["windows"]] == ["main"]
dev_url = urlparse(config["build"]["devUrl"])
assert (dev_url.scheme, dev_url.hostname, dev_url.port) == ("http", "127.0.0.1", 1438)
assert config["plugins"]["deep-link"]["desktop"]["schemes"] == ["openrtc-assistant-avatar"]

inputs = []
def record(path, role):
    path = path.resolve()
    assert path.is_relative_to(root), f"Input leaves frozen checkout: {path}"
    assert path.is_file(), f"Missing {role}: {path}"
    inputs.append({"role": role, "path": str(path.relative_to(root)),
                   "bytes": path.stat().st_size,
                   "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})

icons = config["bundle"].get("icon", [])
assert any(icon.endswith(".png") for icon in icons), "generate_context needs an explicit PNG"
for icon in icons:
    path = shell / icon
    record(path, "context icon")
    if path.suffix == ".png":
        data = path.read_bytes()
        assert data[:8] == b"\x89PNG\r\n\x1a\n"
        width, height, depth, color = struct.unpack(">IIBB", data[16:26])
        assert width > 0 and height > 0 and depth == 8 and color == 6, "Icon must be RGBA PNG"
if config["app"].get("trayIcon"):
    record(shell / config["app"]["trayIcon"]["iconPath"], "tray icon")

dist = (shell / config["build"]["frontendDist"]).resolve()
record(dist / "index.html", "fresh derivative frontend")
assert not list(dist.rglob("*.vrm")), "No model asset may be bundled"
for source in config["bundle"].get("resources", {}):
    path = shell / source
    assert path.exists(), f"Missing resource: {path}"
    if path.is_dir():
        files = sorted(p for p in path.rglob("*") if p.is_file())
        assert files, f"Empty resource directory: {path}"
        for file in files:
            record(file, "bundle resource")
    else:
        record(path, "bundle resource")
for binary in config["bundle"].get("externalBin", []):
    record(shell / f"{binary}-aarch64-apple-darwin", "sidecar presence only; never executed")
record(root / "apps/desktop/src-tauri/build_commands.rs", "canonical command manifest")
permissions = sorted((root / "apps/desktop/src-tauri/permissions").rglob("*.toml"))
assert permissions
for file in permissions:
    record(file, "canonical permission definition")
print(json.dumps({"status": "pass", "inputs": inputs,
                  "scope": "debug context prerequisites; no runtime or release qualification"}, indent=2))
