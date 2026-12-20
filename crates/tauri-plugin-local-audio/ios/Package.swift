// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "tauri-plugin-local-audio",
    platforms: [.iOS(.v13)],
    products: [
        .library(
            name: "tauri-plugin-local-audio",
            type: .static,
            targets: ["tauri-plugin-local-audio"]
        )
    ],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .binaryTarget(
            name: "SherpaOnnxBinary",
            path: "Frameworks/sherpa-onnx.xcframework"
        ),
        .binaryTarget(
            name: "OnnxRuntimeBinary",
            path: "Frameworks/onnxruntime.xcframework"
        ),
        .target(
            name: "CSherpaOnnx",
            dependencies: ["SherpaOnnxBinary", "OnnxRuntimeBinary"],
            path: "Sources/CSherpaOnnx",
            publicHeadersPath: "include"
        ),
        .target(
            name: "tauri-plugin-local-audio",
            dependencies: [
                .byName(name: "Tauri"),
                "CSherpaOnnx",
                "SherpaOnnxBinary",
                "OnnxRuntimeBinary",
            ],
            path: "Sources",
            exclude: ["CSherpaOnnx"]
        )
    ]
)
