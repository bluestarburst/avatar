import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const assistantRoot = resolve(import.meta.dirname, "..");
const reports = [];
// Avatar ships no character model; the person chooses a VRM.
const shippedModelDir = (app) => join(assistantRoot, "apps", app, "dist", "models");

for (const app of ["desktop", "mobile"]) {
  const assetsDir = join(assistantRoot, "apps", app, "dist", "assets");
  const assets = readdirSync(assetsDir);
  if (existsSync(shippedModelDir(app)) && readdirSync(shippedModelDir(app)).some((name) => /\.vrm$/i.test(name))) {
    throw new Error(`[bundle-resources] ${app} must not bundle a character model; the person chooses one.`);
  }
  const forbidden = assets.filter((name) =>
    /^openrtc_bg.*\.wasm$/i.test(name) || /\.jsep(?:-|\.|$)/i.test(name)
  );
  if (forbidden.length > 0) {
    throw new Error(
      `[bundle-resources] ${app} includes forbidden browser/native-overlap assets: ${forbidden.join(", ")}`,
    );
  }

  const ortWasm = assets.filter((name) =>
    /^ort-wasm-simd-threaded-.*\.wasm$/i.test(name)
  );
  // Pocket TTS and the existing local voice engine require their qualified
  // ONNX versions. Neither GPU/JSEP engines nor model weights are embedded.
  if (ortWasm.length !== 2) {
    throw new Error(
      `[bundle-resources] ${app} must ship exactly two qualified CPU ONNX runtimes, found ${ortWasm.length}.`,
    );
  }
  const runtimeSizes = ortWasm.map(name => statSync(join(assetsDir, name)).size);
  const ortBytes = runtimeSizes.reduce((sum, size) => sum + size, 0);
  if (runtimeSizes.some(size => size > 14_000_000)) {
    throw new Error(
      `[bundle-resources] ${app} ONNX runtimes exceed the 14 MB per-runtime binary budget (${ortBytes} bytes).`,
    );
  }

  const embeddedModels = assets.filter((name) => /\.(onnx|npz|bin)$/i.test(name));
  if (embeddedModels.length > 0) {
    throw new Error(
      `[bundle-resources] ${app} embeds on-demand speech models: ${embeddedModels.join(", ")}`,
    );
  }

  reports.push({
    app,
    openRtcBrowserWasmIncluded: false,
    onnxRuntimeCount: ortWasm.length,
    onnxRuntimeBytes: ortBytes,
    speechModelsEmbedded: false,
  });
}

console.log(JSON.stringify({ ok: true, reports }));
