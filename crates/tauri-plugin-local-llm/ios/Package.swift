// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "tauri-plugin-local-llm",
    platforms: [.iOS(.v15)],
    products: [.library(name: "tauri-plugin-local-llm", type: .static, targets: ["LocalLlm"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        // Headers only: llama.framework is embedded and weak-linked by the app.
        .target(
            name: "CLocalLlm",
            path: "Sources/CLocalLlm",
            cSettings: [.headerSearchPath("../../Frameworks/llama.xcframework/ios-arm64/llama.framework/Headers")]
        ),
        .target(name: "LocalLlm", dependencies: [.byName(name: "Tauri"), "CLocalLlm"], path: "Sources/LocalLlm"),
    ]
)
