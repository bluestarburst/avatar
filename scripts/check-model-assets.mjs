import { closeSync, lstatSync, openSync, readSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const weight = /\.(?:gguf|ggml|safetensors|onnx(?:_data)?|np[yz]|pt|pth|ckpt|tflite|mlmodelc?|mlpackage|vrm|bin|ptl|h5|pb|ort)(?:\.(?:part|data|gz|br|zip|xz|zst))?$/i;

export function assertAsset(path) {
  if (weight.test(path)) throw new Error("On-demand model or binary asset: " + path);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error("Linked bundle asset: " + path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) assertAsset(join(path, name));
    return;
  }
  if (!stat.isFile()) throw new Error("Unexpected bundle entry: " + path);
  // Identify renamed GGUF, NumPy and safetensors files without reading whole weights.
  const fd = openSync(path, "r");
  const header = Buffer.alloc(32);
  try { readSync(fd, header); } finally { closeSync(fd); }
  if (header.toString("latin1", 0, 4) === "GGUF" ||
      header.toString("latin1", 0, 6) === "\x93NUMPY" ||
      (header[8] === 123 && header.readBigUInt64LE() > 0n &&
       header.readBigUInt64LE() <= BigInt(Math.max(0, stat.size - 8)))) {
    throw new Error("Model data in " + path);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = process.argv[2];
  if (!["desktop", "mobile", "avatar-web", "firebase/auth-broker"].includes(app)) throw new Error("Expected app name");
  const root = resolve(import.meta.dirname, "../apps", app);
  assertAsset(join(root, "dist"));
  if (app === "desktop" || app === "mobile") {
    const native = join(root, "src-tauri");
    const { bundle } = JSON.parse(readFileSync(join(native, "tauri.conf.json"), "utf8"));
    for (const resource of Object.keys(bundle.resources)) assertAsset(resolve(native, resource));
  }
}
