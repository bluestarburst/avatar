#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "crates", "tauri-plugin-local-audio");
const cache = join(root, ".native-cache", "sherpa-onnx", "1.13.4");
const requested = new Set(process.argv.slice(2));
const prepareIos = requested.size === 0 || requested.has("--all") || requested.has("--ios");
const prepareAndroid = requested.size === 0 || requested.has("--all") || requested.has("--android");

const IOS = {
  name: "sherpa-onnx-v1.13.4-ios-no-tts.tar.bz2",
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.4/sherpa-onnx-v1.13.4-ios-no-tts.tar.bz2",
  bytes: 41_692_409,
  sha256: "dcc5f1748144e88bdb17dfb7b9e5d06d194f478cdb6047adc133f9480c473b1a",
};
const ANDROID = {
  name: "sherpa-onnx-1.13.4.aar",
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.4/sherpa-onnx-1.13.4.aar",
  bytes: 48_847_529,
  sha256: "03f9c4df965f21c71269365a7951a7f23b5696fddd093fa318c80d65550ab780",
};

await mkdir(cache, { recursive: true });
if (prepareIos) await installIos();
if (prepareAndroid) await installAndroid();

async function installIos() {
  const destination = join(plugin, "ios", "Frameworks");
  if (
    await exists(join(destination, "sherpa-onnx.xcframework", "Info.plist"))
    && await exists(join(destination, "onnxruntime.xcframework", "Info.plist"))
  ) {
    await finalizeIosArtifacts(destination);
    console.log("[mobile-speech] verified iOS frameworks already prepared");
    return;
  }
  const archive = await fetchVerified(IOS);
  const temporary = await mkdtemp(join(tmpdir(), "assistant-sherpa-ios."));
  try {
    await run("tar", ["-xjf", archive, "-C", temporary]);
    const extracted = join(temporary, "build-ios-no-tts");
    await mkdir(destination, { recursive: true });
    await cp(
      join(extracted, "sherpa-onnx.xcframework"),
      join(destination, "sherpa-onnx.xcframework"),
      { recursive: true, force: false },
    );
    await cp(
      join(extracted, "ios-onnxruntime", "1.27.0", "onnxruntime.xcframework"),
      join(destination, "onnxruntime.xcframework"),
      { recursive: true, force: false },
    );
    await finalizeIosArtifacts(destination);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  console.log("[mobile-speech] prepared sherpa-onnx 1.13.4 iOS frameworks");
}

async function finalizeIosArtifacts(destination) {
  const sherpaFramework = join(destination, "sherpa-onnx.xcframework");
  const onnxFramework = join(destination, "onnxruntime.xcframework");
  for (const slice of ["ios-arm64", "ios-arm64_x86_64-simulator"]) {
    const directory = join(sherpaFramework, slice);
    const swiftPmLibrary = join(directory, "libsherpa-onnx.a");
    await rm(swiftPmLibrary, { force: true });
    await copyFile(join(directory, "sherpa-onnx.a"), swiftPmLibrary);
    const onnxSlice = join(onnxFramework, slice);
    const architectures = slice === "ios-arm64" ? ["arm64"] : ["arm64", "x86_64"];
    for (const architecture of architectures) {
      const suffix = architectures.length === 1 ? "" : `_${architecture}`;
      const rustSherpa = join(directory, `librust_sherpa_onnx${suffix}.a`);
      const rustOnnx = join(onnxSlice, `libonnxruntime_rust${suffix}.a`);
      await rm(rustSherpa, { force: true });
      await rm(rustOnnx, { force: true });
      if (architectures.length === 1) {
        await copyFile(join(directory, "sherpa-onnx.a"), rustSherpa);
      } else {
        await run("xcrun", [
          "lipo",
          join(directory, "sherpa-onnx.a"),
          "-thin",
          architecture,
          "-output",
          rustSherpa,
        ]);
      }
      await run("xcrun", [
        "lipo",
        join(onnxSlice, "onnxruntime.framework", "onnxruntime"),
        "-thin",
        architecture,
        "-output",
        rustOnnx,
      ]);
    }
  }
  const plistPath = join(sherpaFramework, "Info.plist");
  const plist = (await readFile(plistPath, "utf8"))
    .replaceAll("<string>sherpa-onnx.a</string>", "<string>libsherpa-onnx.a</string>");
  await writeFile(plistPath, plist, "utf8");
  const generatedHeader = join(
    plugin,
    "ios",
    "Sources",
    "CSherpaOnnx",
    "include",
    "c-api.h",
  );
  await mkdir(dirname(generatedHeader), { recursive: true });
  await copyFile(
    join(sherpaFramework, "Headers", "sherpa-onnx", "c-api", "c-api.h"),
    generatedHeader,
  );
}

async function installAndroid() {
  const destination = join(plugin, "android", "libs", ANDROID.name);
  if (await verified(destination, ANDROID)) {
    console.log("[mobile-speech] verified Android AAR already prepared");
    return;
  }
  const archive = await fetchVerified(ANDROID);
  await mkdir(dirname(destination), { recursive: true });
  const partial = `${destination}.partial`;
  await copyFile(archive, partial);
  await rename(partial, destination);
  console.log("[mobile-speech] prepared sherpa-onnx 1.13.4 Android AAR");
}

async function fetchVerified(artifact) {
  const destination = join(cache, artifact.name);
  if (await verified(destination, artifact)) return destination;
  const response = await fetch(artifact.url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`download ${artifact.name}: HTTP ${response.status}`);
  }
  const reported = Number(response.headers.get("content-length"));
  if (Number.isFinite(reported) && reported !== artifact.bytes) {
    throw new Error(`${artifact.name} size changed: expected ${artifact.bytes}, got ${reported}`);
  }
  const partial = `${destination}.partial`;
  const output = await open(partial, "w", 0o600);
  try {
    await pipeline(Readable.fromWeb(response.body), output.createWriteStream());
  } finally {
    await output.close().catch(() => undefined);
  }
  if (!(await verified(partial, artifact))) {
    await rm(partial, { force: true });
    throw new Error(`${artifact.name} failed pinned size or SHA-256 verification`);
  }
  await rename(partial, destination);
  return destination;
}

async function verified(path, artifact) {
  try {
    if ((await stat(path)).size !== artifact.bytes) return false;
    const hash = createHash("sha256");
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex") === artifact.sha256;
  } catch {
    return false;
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function run(command, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", rejectPromise);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${command} exited with ${code}`));
    });
  });
}
