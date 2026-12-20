#[path = "../../../../apps/desktop/src-tauri/build_commands.rs"]
mod assistant_commands;
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new()
                .commands(assistant_commands::COMMANDS)
                .permissions_path_pattern("../../../../apps/desktop/src-tauri/permissions/**/*"),
        ),
    )
    .expect("build derivative context using canonical Assistant command permissions");
}
