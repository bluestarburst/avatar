#!/usr/bin/env node
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const assistantRoot = resolve(scriptDir, "..");
const fabricRootOption = process.argv.find((argument) => argument.startsWith("--fabric-root="));
const fabricRoot = fabricRootOption
  ? resolve(fabricRootOption.slice("--fabric-root=".length))
  : resolve(assistantRoot, "..", "fabric");
try {
  if (!(await stat(join(fabricRoot, "Cargo.toml"))).isFile()) throw new Error("not a file");
} catch {
  throw new Error(`Fabric source is unavailable at ${fabricRoot}; pass --fabric-root=<checkout>.`);
}
const target = process.argv.find((argument) => argument.startsWith("--target="))?.slice("--target=".length)
  ?? detectHostTarget();
const windows = target.includes("windows");
const binaryName = windows ? "fabric.exe" : "fabric";
const outputDir = join(assistantRoot, "apps", "desktop", "src-tauri", "binaries");
const outputPath = join(outputDir, `fabric-${target}${windows ? ".exe" : ""}`);

run("cargo", [
  "build",
  "--release",
  "--locked",
  "--target",
  target,
  "--manifest-path",
  join(fabricRoot, "Cargo.toml"),
  "-p",
  "fabric-cli",
]);

const builtPath = join(fabricRoot, "target", target, "release", binaryName);
const serveHelp = spawnSync(builtPath, ["serve", "--help"], { encoding: "utf8" });
const mcpHelp = spawnSync(builtPath, ["mcp", "--help"], { encoding: "utf8" });
const binary = await readFile(builtPath);
if (serveHelp.status !== 0 || !serveHelp.stdout.includes("--owner-token-ref")
  || !serveHelp.stdout.includes("--proxy-bind") || mcpHelp.status !== 0
  || !mcpHelp.stdout.includes("--daemon-address")) {
  throw new Error("Built Fabric sidecar lacks Assistant's authenticated admin and MCP proxy contract.");
}
if (!binary.includes(Buffer.from("FABRIC_SIGNING_KEY_REF"))
  || !binary.includes(Buffer.from(windows ? "FABRIC_DAEMON_TOKEN_SERVICE" : "FABRIC_MANAGED_SECRET_DIR"))) {
  throw new Error("Built Fabric sidecar lacks Assistant's owner-only managed credential store.");
}
if (!windows && target === detectHostTarget()) await verifyManagedCredentials(builtPath);
await mkdir(outputDir, { recursive: true });
await copyFile(builtPath, outputPath);
if (!windows) await chmod(outputPath, 0o755);
console.log(`[fabric-sidecar] wrote ${outputPath}`);

async function verifyManagedCredentials(executable) {
  const root = await mkdtemp(join(tmpdir(), "assistant-fabric-sidecar-"));
  const secrets = join(root, "managed-secrets");
  try {
    const result = spawnSync(executable, [
      "daemon", "--bind", "127.0.0.1:0", "--proxy-bind", "127.0.0.1:0",
    ], {
      env: {
        ...process.env,
        FABRIC_DATABASE: join(root, "catalog.sqlite"),
        FABRIC_MANAGED_SECRET_DIR: secrets,
        FABRIC_SIGNING_KEY_REF: "app.openrtc.avatar.desktop.fabric-signing-key-v1",
        FABRIC_DAEMON_TOKEN_SERVICE: "app.openrtc.avatar.desktop.fabric-owner-v1",
      },
      encoding: "utf8",
      timeout: 3000,
    });
    if (result.error?.code !== "ETIMEDOUT") {
      throw new Error("Managed Fabric daemon exited before its credential store could be verified.");
    }
    const directory = await stat(secrets);
    if ((directory.mode & 0o777) !== 0o700) {
      throw new Error("Managed Fabric credential directory is not owner-only.");
    }
    for (const name of ["app.openrtc.avatar.desktop.fabric-signing-key-v1", "fabric.daemon.owner-token"]) {
      const credential = await stat(join(secrets, name));
      if (!credential.isFile() || (credential.mode & 0o777) !== 0o600) {
        throw new Error(`Managed Fabric credential ${name} is not owner-only.`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function detectHostTarget() {
  const direct = spawnSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" });
  if (direct.status === 0 && direct.stdout.trim()) return direct.stdout.trim();
  const fallback = spawnSync("rustc", ["-Vv"], { encoding: "utf8" });
  const hostLine = fallback.stdout.split(/\r?\n/).find((line) => line.startsWith("host:"));
  if (!hostLine) throw new Error("Unable to detect Rust host target; pass --target=<triple>.");
  return hostLine.split(":")[1].trim();
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: assistantRoot, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status ?? "unknown"}`);
}
