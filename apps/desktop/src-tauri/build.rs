mod assistant_commands {
    include!("build_commands.rs");
}
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // The Avatar mode overlay is a Swift static library; its concurrency
        // runtime resolves from the system dyld cache through this rpath.
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        println!("cargo:rerun-if-changed=src/traffic_lights.m");
        cc::Build::new().file("src/traffic_lights.m")
            .flag("-fobjc-arc").flag("-fblocks").compile("assistant_window_chrome");
    }
    // The E2E harness embeds a run-specific Vite bundle. Force Tauri's asset
    // codegen to refresh instead of reusing a non-E2E incremental build.
    println!("cargo:rerun-if-env-changed=ASSISTANT_NATIVE_APP_E2E_BUILD_ID");
    // Native conversation / handoff / goals are selected via option_env in lib.rs.
    // Rebuild when local or CI toggles the shipping gate so debug bundles match release.
    println!("cargo:rerun-if-env-changed=ASSISTANT_HERMES_NATIVE_HARNESS_VERSION");
    emit_native_harness_build_setting();
    // Managed setup launch is also option_env in assistant_setup.rs. Bake it the
    // same way as the native harness so Finder-launched release apps still run
    // profile refresh without a shell export. Cargo must rebuild when toggled.
    println!("cargo:rerun-if-env-changed=VITE_ASSISTANT_MANAGED_SETUP_VERSION");
    emit_managed_setup_build_setting();
    verify_release_fabric_sidecar();
    emit_public_openrtc_build_setting("VITE_OPENRTC_API_KEY", "ASSISTANT_OPENRTC_API_KEY");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(assistant_commands::COMMANDS)),
    )
    .expect("failed to run Tauri build script");
}

/// Ship the native Hermes conversation gate in every build profile. Explicit
/// `ASSISTANT_HERMES_NATIVE_HARNESS_VERSION=0` retains the rollback lane.
/// `option_env!` in `lib.rs` reads this rustc-env so Finder-launched apps still
/// route model settings through the native Hermes owner without a shell export;
/// otherwise debug bundles fall back to the legacy ACP route and Settings shows
/// no usable model result.
fn emit_native_harness_build_setting() {
    let value = match std::env::var("ASSISTANT_HERMES_NATIVE_HARNESS_VERSION").ok().as_deref().map(str::trim) {
        Some("0") => return,
        _ => "1",
    };
    println!("cargo:rustc-env=ASSISTANT_HERMES_NATIVE_HARNESS_VERSION={value}");
}

/// Ship managed Hermes setup (launch-time profile refresh) in every build.
/// Without this, `assistant_setup::launch` silently no-ops, setup stays paused
/// after a rebuild, and conversations fail to load until someone rediscovers
/// exporting `VITE_ASSISTANT_MANAGED_SETUP_VERSION=1` and cleaning the target.
/// Release builds hard-fail if the gate is explicitly turned off.
fn emit_managed_setup_build_setting() {
    let release = std::env::var("PROFILE").as_deref() == Ok("release");
    let value = match std::env::var("VITE_ASSISTANT_MANAGED_SETUP_VERSION")
        .ok()
        .as_deref()
        .map(str::trim)
    {
        Some("0") if release => {
            panic!(
                "Release desktop builds require managed setup. Unset VITE_ASSISTANT_MANAGED_SETUP_VERSION \
                 or set it to 1. Set =0 only for debug rollback. Without this gate, launch skips \
                 profile refresh and the installed app shows Hermes setup paused / conversations \
                 that cannot load. See AGENTS.md (Desktop rebuild / install — mandatory)."
            );
        }
        Some("0") => return,
        Some("1") | None => "1",
        Some(other) => panic!(
            "VITE_ASSISTANT_MANAGED_SETUP_VERSION must be 0 or 1, got {other:?}"
        ),
    };
    println!("cargo:rustc-env=VITE_ASSISTANT_MANAGED_SETUP_VERSION={value}");
}

fn verify_release_fabric_sidecar() {
    if std::env::var("PROFILE").as_deref() != Ok("release") {
        return;
    }
    let target = std::env::var("TARGET").expect("Cargo target is unavailable");
    let manifest = std::path::PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("Cargo manifest directory is unavailable"),
    );
    let suffix = if target.contains("windows") {
        ".exe"
    } else {
        ""
    };
    let sidecar = manifest
        .join("binaries")
        .join(format!("fabric-{target}{suffix}"));
    println!("cargo:rerun-if-changed={}", sidecar.display());
    let binary = std::fs::read(&sidecar).unwrap_or_else(|error| {
        panic!(
            "Fabric release sidecar is unavailable at {}: {error}",
            sidecar.display()
        )
    });
    assert!(
        binary.windows(b"FABRIC_SIGNING_KEY_REF".len())
            .any(|bytes| bytes == b"FABRIC_SIGNING_KEY_REF"),
        "Fabric release sidecar lacks app-owned signing-key support; rerun pnpm fabric:bootstrap-sidecar with the updated Fabric checkout"
    );
    assert!(
        binary.windows(b"FABRIC_DAEMON_TOKEN_SERVICE".len())
            .any(|bytes| bytes == b"FABRIC_DAEMON_TOKEN_SERVICE"),
        "Fabric release sidecar lacks app-owned owner-token support; rerun pnpm fabric:bootstrap-sidecar with the updated Fabric checkout"
    );
}

/// The publishable OpenRTC key is already in the WebView bundle. Embed the
/// same value for the native plugin; account assertions remain runtime-only.
fn emit_public_openrtc_build_setting(source: &str, target: &str) {
    println!("cargo:rerun-if-env-changed={source}");
    let value = std::env::var(source)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| read_dotenv_value(source));
    if let Some(value) = value {
        println!("cargo:rustc-env={target}={value}");
    }
}

fn read_dotenv_value(key: &str) -> Option<String> {
    let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").ok()?);
    let dotenv = manifest.join("../../..").join(".env");
    println!("cargo:rerun-if-changed={}", dotenv.display());
    let contents = std::fs::read_to_string(dotenv).ok()?;
    contents.lines().find_map(|line| {
        let line = line.trim();
        let value = line.strip_prefix(&format!("{key}="))?.trim();
        (!value.is_empty() && !value.starts_with('#')).then(|| value.trim_matches('"').to_string())
    })
}
