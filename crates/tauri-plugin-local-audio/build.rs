use std::{env, path::PathBuf};

const COMMANDS: &[&str] = &[
    "call_control",
    "prepare_playback",
    "register_listener",
    "remove_listener",
    "start_capture",
    "stop_capture",
    "stop_and_transcribe",
    "cancel_capture",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .ios_path("ios")
        .build();

    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        link_ios_sherpa();
    }
}

fn link_ios_sherpa() {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"));
    let target = env::var("TARGET").expect("target triple");
    let slice = if target.ends_with("-sim") || target.starts_with("x86_64-") {
        "ios-arm64_x86_64-simulator"
    } else {
        "ios-arm64"
    };
    let frameworks = manifest.join("ios").join("Frameworks");
    let sherpa = frameworks.join("sherpa-onnx.xcframework").join(slice);
    let onnx = frameworks.join("onnxruntime.xcframework").join(slice);
    let library_suffix = if slice.ends_with("-simulator") {
        if target.starts_with("x86_64-") {
            "_x86_64"
        } else {
            "_arm64"
        }
    } else {
        ""
    };
    println!("cargo:rustc-link-search=native={}", sherpa.display());
    println!("cargo:rustc-link-search=native={}", onnx.display());
    println!("cargo:rustc-link-lib=static=rust_sherpa_onnx{library_suffix}");
    println!("cargo:rustc-link-lib=static=onnxruntime_rust{library_suffix}");
    println!("cargo:rustc-link-lib=c++");
    println!("cargo:rerun-if-changed=ios/Frameworks/sherpa-onnx.xcframework/Info.plist");
    println!("cargo:rerun-if-changed=ios/Frameworks/onnxruntime.xcframework/Info.plist");
}
