use std::{env, path::PathBuf};

const COMMANDS: &[&str] = &["status", "install", "remove", "load", "generate", "cancel", "unload"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
    println!("cargo:rerun-if-changed=model.json");
    println!("cargo:rerun-if-changed=qualification.json");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        link_ios_llama();
    }
}

/// The Swift shim calls llama.cpp; the app embeds and weak-links the verified
/// framework, and the crate's own dynamic library links it here.
fn link_ios_llama() {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"));
    let target = env::var("TARGET").expect("target triple");
    let slice = if target.ends_with("-sim") || target.starts_with("x86_64-") {
        "ios-arm64_x86_64-simulator"
    } else {
        "ios-arm64"
    };
    let framework = manifest.join("ios/Frameworks/llama.xcframework").join(slice);
    if !framework.join("llama.framework/llama").exists() {
        panic!("llama.cpp framework is missing; run `node scripts/prepare-mobile-llm.mjs` first");
    }
    println!("cargo:rustc-link-search=framework={}", framework.display());
    println!("cargo:rustc-link-lib=framework=llama");
    println!("cargo:rerun-if-changed=ios/Frameworks/llama.xcframework/.archive-sha256");
}
