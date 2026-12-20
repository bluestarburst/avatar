use std::{env, path::PathBuf, process::Command};
fn main() {
    tauri_plugin::Builder::new(&["attach", "resize", "set_regions", "move_by", "dispose", "set_visible", "read_selected_model", "read_selected_animation", "placement", "settings_menu", "settings_action", "stop_guidance", "desktop_control", "guidance_goal"]).build();
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // The plugin's own test executable links the Windows owner, which pulls
        // in wry's comctl32 v6 imports (TaskDialogIndirect). Product binaries
        // embed this manifest through tauri-build; the unit-test executable
        // needs it to load.
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let controller = root.join("../AvatarOverlayController.swift");
    let debug=root.join("../AvatarGeometryDebug.swift");
    let bridge = root.join("../AvatarOverlayBridge.swift");
    let guidance = root.join("../AvatarGuidancePlacement.swift");
    let target = root.join("../AvatarGuidanceTarget.swift");
    for path in [&controller, &bridge, &debug, &guidance, &target] {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    let sdk_output = Command::new("xcrun")
        .arg("--show-sdk-path")
        .output()
        .expect("locate installed SDK");
    assert!(sdk_output.status.success(), "installed SDK unavailable");
    let sdk = String::from_utf8(sdk_output.stdout)
        .unwrap()
        .trim()
        .to_owned();
    let status = Command::new("xcrun")
        .args([
            "swiftc",
            "-emit-library",
            "-static",
            "-parse-as-library",
            "-swift-version",
            "6",
            "-module-name",
            "AssistantAvatarOverlay",
            "-module-cache-path",
        ])
        .arg(output.join("swift-module-cache"))
        .arg("-sdk")
        .arg(&sdk)
        .arg(&controller)
        .arg(&bridge)
        .arg(&debug)
        .arg(&guidance)
        .arg(&target)
        .arg("-o")
        .arg(output.join("libassistant_avatar_overlay.a"))
        .status()
        .expect("run installed Swift compiler");
    assert!(
        status.success(),
        "Swift overlay static-library compilation failed"
    );
    println!("cargo:rustc-link-search=native={}", output.display());
    println!("cargo:rustc-link-search=native={}/usr/lib/swift", sdk);
    // Swift's static archive references concurrency dylibs through @rpath.
    // The product binaries already carry this path; the plugin's own test
    // executable also needs it to resolve the system dyld-cache runtime.
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=assistant_avatar_overlay");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=WebKit");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=dylib=swiftCore");
}
