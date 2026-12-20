"""Read-only preflight for direct Cargo plugin permission metadata."""
from pathlib import Path
import json
import tomllib

root = Path(__file__).resolve().parents[3]
shell = root / "experiments/avatar-feasibility/native/derivative-shell"
baseline = root / "apps/desktop/src-tauri"
manifest = tomllib.loads((shell / "Cargo.toml").read_text())
host = tomllib.loads((baseline / "Cargo.toml").read_text())
lock = tomllib.loads((shell / "Cargo.lock").read_text())
capability = json.loads((shell / "capabilities/avatar-main.json").read_text())
host_capability = json.loads((baseline / "capabilities/desktop-main.json").read_text())

overlay_permissions = {
    f"assistant-avatar-overlay:allow-{command}"
    for command in ("attach", "set-regions", "move-by", "dispose", "set-visible", "read-selected-model", "read-selected-animation", "placement", "settings-menu", "settings-action")
}
expected_permissions = {
    p for p in host_capability["permissions"] if not p.startswith("updater:")
} | overlay_permissions
assert set(capability["permissions"]) == expected_permissions, "Capability drift"
assert capability["windows"] == ["main"] and capability["platforms"] == ["macOS"]
assert not capability.get("remote"), "Remote origins must remain absent"
assert "tauri-plugin-updater" not in manifest["dependencies"]

namespaces = {p.split(":", 1)[0] for p in capability["permissions"] if ":" in p}
coverage = {}
for namespace in sorted(namespaces):
    crate = (
        "tauri" if namespace == "core"
        else "openrtc-tauri-plugin" if namespace == "openrtc-tauri-plugin"
        else f"tauri-plugin-{namespace}"
    )
    assert crate in manifest["dependencies"], f"Missing direct metadata dependency: {crate}"
    dependency = manifest["dependencies"][crate]
    if crate in host["dependencies"] and crate != "tauri":
        canonical = host["dependencies"][crate]
        canonical = {"version": canonical} if isinstance(canonical, str) else canonical
        dependency = {"version": dependency} if isinstance(dependency, str) else dependency
        assert dependency.get("default-features", True) == canonical.get("default-features", True)
        assert set(dependency.get("features", [])) == set(canonical.get("features", []))
        locked = [p["version"] for p in lock["package"] if p["name"] == crate]
        assert len(locked) == 1 and dependency["version"] == f"={locked[0]}", crate
    coverage[namespace] = crate

json_version = next(p["version"] for p in lock["package"] if p["name"] == "serde_json")
assert manifest["dependencies"].get("serde_json") == f"={json_version}", "Missing frozen macro dependency"
shell_lock = next(p for p in lock["package"] if p["name"] == "assistant-avatar-shell")
assert "serde_json" in shell_lock["dependencies"]
assert set(coverage.values()) <= set(shell_lock["dependencies"]), "Lock root omits metadata crates"
entry = (shell / "src/main.rs").read_text()
assert entry.count("builder.plugin(") == 1
assert "builder.plugin(tauri_plugin_assistant_avatar_overlay::init())" in entry
assert entry.count("run_with_native_composition(") == 1
print(json.dumps({"status": "pass", "directPermissionMetadata": coverage,
                  "capabilityPermissions": len(expected_permissions),
                  "pluginInitialization": "shared host plus one overlay"}, indent=2))
