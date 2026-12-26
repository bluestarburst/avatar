import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { patchIosSystemLibraries } from "./ios-generated-project.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const name = "llama-b10000-xcframework.zip";
const artifact = {
  url: "https://github.com/ggml-org/llama.cpp/releases/download/b10000/" + name,
  bytes: 258_616_572,
  sha256: "325b862774bfbb19d3002449d895b174f6f4c9a681bbd689d2c74c0c0b73d0bb",
};
const archive = join(root, ".native-cache", name);
const frameworks = join(root, "crates/tauri-plugin-local-llm/ios/Frameworks");
const framework = join(frameworks, "llama.xcframework");
const slices = ["ios-arm64", "ios-arm64_x86_64-simulator"];

await mkdir(dirname(archive), { recursive: true });
await mkdir(frameworks, { recursive: true });
if (!(await verified(archive))) {
  const partial = archive + "." + process.pid + ".partial";
  try {
    const response = await fetch(artifact.url);
    if (!response.ok || !response.body) throw new Error("llama.cpp download returned HTTP " + response.status);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: "wx", mode: 0o600 }));
    if (!(await verified(partial))) throw new Error("llama.cpp download failed pinned size or SHA-256 verification");
    await rename(partial, archive);
  } finally {
    await rm(partial, { force: true });
  }
}

if (!(await prepared())) {
  const temp = await mkdtemp(join(frameworks, "extract-"));
  try {
    const base = "build-apple/llama.xcframework";
    run("tar", ["-xf", archive, "-C", temp, base + "/Info.plist", ...slices.map(slice => base + "/" + slice + "/llama.framework")]);
    const extracted = join(temp, base);
    // Keep the two iOS libraries and their metadata. Other Apple platforms
    // and debug symbols are outside this app's supported runtime.
    run("python3", ["-c", [
      "import plistlib, sys",
      "file = sys.argv[1]",
      "with open(file, 'rb') as f: info = plistlib.load(f)",
      "info['AvailableLibraries'] = [x for x in info['AvailableLibraries'] if x['SupportedPlatform'] == 'ios']",
      "for item in info['AvailableLibraries']: item.pop('DebugSymbolsPath', None)",
      "with open(file, 'wb') as f: plistlib.dump(info, f)",
    ].join("\n"), join(extracted, "Info.plist")]);
    await writeFile(join(extracted, ".archive-sha256"), artifact.sha256);
    await rm(framework, { recursive: true, force: true });
    await rename(extracted, framework);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
console.log("[mobile-llm] verified llama.cpp b10000 (iOS device and simulator)");

// The generated Xcode project is not checked in; patch it whenever it exists. Embed the framework and
// weak-link it: the app supports iOS 15, the framework needs iOS 16.4, and the
// plugin reports the runtime unsupported below 16.4 instead of crashing.
const project = join(root, "apps/mobile/src-tauri/gen/apple");
const spec = join(project, "project.yml");
if (process.argv.includes("--xcode") || (await exists(spec))) {
  const path = "../../../../../crates/tauri-plugin-local-llm/ios/Frameworks/llama.xcframework";
  const dependency = [
    "      - framework: " + path,
    "        embed: true",
    "        weak: true",
    "        codeSign: true",
  ].join("\n");
  let source = patchIosSystemLibraries(await readFile(spec, "utf8"));
  // Drop any earlier llama.xcframework entry before adding the current one.
  source = source.replace(/      - framework: [^\n]*llama\.xcframework\n(?:        [^\n]*\n)*/g, "");
  const anchor = "      - framework: libapp.a";
  if (!source.includes(anchor)) throw new Error("Could not find the iOS application dependency list in " + spec);
  await writeFile(spec, source.replace(anchor, dependency + "\n" + anchor));
  run("xcodegen", ["generate", "--spec", spec], project);
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function verified(path) {
  try {
    if ((await stat(path)).size !== artifact.bytes) return false;
    const hash = createHash("sha256");
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex") === artifact.sha256;
  } catch {
    return false;
  }
}

async function prepared() {
  try {
    if ((await readFile(join(framework, ".archive-sha256"), "utf8")) !== artifact.sha256) return false;
    for (const slice of slices) {
      await access(join(framework, slice, "llama.framework/llama"));
    }
    return true;
  } catch {
    return false;
  }
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + " exited with " + result.status);
}
