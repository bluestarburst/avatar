#!/usr/bin/env node
// Hosted /app/ must ship exactly one OpenRTC browser WASM runtime and must not
// embed the native-only factory string (same contract as Plutonium's hosted check).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const assetsRoot = resolve(import.meta.dirname, "../apps/avatar-web/dist/assets");
if (!existsSync(assetsRoot)) {
  throw new Error("avatar-web assets are missing; run the avatar-web build first");
}

const assetNames = readdirSync(assetsRoot);
const javascriptAssets = assetNames.filter((name) => name.endsWith(".js"));
const nativeBridgeError = "Native OpenRTC requires the Tauri IPC bridge.";
const nativeLeaks = javascriptAssets.filter((name) =>
  readFileSync(resolve(assetsRoot, name), "utf8").includes(nativeBridgeError),
);
if (nativeLeaks.length > 0) {
  throw new Error(
    `avatar-web contains the native-only OpenRTC factory: ${nativeLeaks.join(", ")}`,
  );
}

const wasmAssets = assetNames.filter((name) =>
  /^openrtc_bg-[0-9A-Za-z_-]+\.wasm$/.test(name),
);
if (wasmAssets.length !== 1) {
  throw new Error(
    `avatar-web must contain exactly one OpenRTC WASM runtime, found ${wasmAssets.length}`,
  );
}

const stubGuard = "Native OpenRTC is unavailable in the Avatar web controller";
const hasStub = javascriptAssets.some((name) =>
  readFileSync(resolve(assetsRoot, name), "utf8").includes(stubGuard),
);
// Stub may be tree-shaken if nothing imports openrtc/native; either is fine.
console.log(JSON.stringify({
  schemaVersion: 1,
  runtime: "browser-wasm",
  wasmAsset: wasmAssets[0],
  nativeFactoryPresent: false,
  nativeStubPresent: hasStub,
}, null, 2));
