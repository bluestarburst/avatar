#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const HERMES_UV_VERSION = "0.14.0";
const HERMES_RG_VERSION = "16.0.0";
const scriptDir = dirname(fileURLToPath(import.meta.url));
const assistantRoot = resolve(scriptDir, "..");
const desktopTauriRoot = join(assistantRoot, "apps/desktop/src-tauri");
const outputDir = join(desktopTauriRoot, "binaries");

const sidecars = {
  uv: {
    version: HERMES_UV_VERSION,
    releaseBaseUrl: `https://github.com/astral-sh/uv/releases/download/${HERMES_UV_VERSION}`,
    outputBase: "uv",
    assets: {
      "aarch64-apple-darwin": {
        archive: "uv-aarch64-apple-darwin.tar.gz",
        sha256: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1",
        binary: "uv",
      },
      "x86_64-apple-darwin": {
        archive: "uv-x86_64-apple-darwin.tar.gz",
        sha256: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45",
        binary: "uv",
      },
      "x86_64-pc-windows-msvc": {
        archive: "uv-x86_64-pc-windows-msvc.zip",
        sha256: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f",
        binary: "uv.exe",
      },
      "x86_64-unknown-linux-gnu": {
        archive: "uv-x86_64-unknown-linux-gnu.tar.gz",
        sha256: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
        binary: "uv",
      },
    },
  },
  rg: {
    version: HERMES_RG_VERSION,
    releaseBaseUrl: `https://github.com/BurntSushi/ripgrep/releases/download/${HERMES_RG_VERSION}`,
    outputBase: "rg",
    assets: {
      "aarch64-apple-darwin": {
        archive: "ripgrep-16.0.0-aarch64-apple-darwin.tar.gz",
        sha256: "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1",
        binary: "rg",
      },
      "x86_64-apple-darwin": {
        archive: "ripgrep-16.0.0-x86_64-apple-darwin.tar.gz",
        sha256: "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa",
        binary: "rg",
      },
      "x86_64-pc-windows-msvc": {
        archive: "ripgrep-16.0.0-x86_64-pc-windows-msvc.zip",
        sha256: "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931",
        binary: "rg.exe",
      },
      "x86_64-unknown-linux-gnu": {
        archive: "ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz",
        sha256: "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
        binary: "rg",
      },
    },
  },
};

const args = new Map(
  process.argv.slice(2)
    .filter((arg) => arg.startsWith("--") && arg.includes("="))
    .map((arg) => {
      const [key, ...value] = arg.slice(2).split("=");
      return [key, value.join("=")];
    }),
);
const target = args.get("target") ?? detectHostTarget();
const requestedTool = args.get("tool");
const selectedTools = requestedTool ? [requestedTool] : Object.keys(sidecars);

await mkdir(outputDir, { recursive: true });
for (const toolName of selectedTools) {
  const tool = sidecars[toolName];
  if (!tool) {
    throw new Error(`Unsupported sidecar '${toolName}'. Supported: ${Object.keys(sidecars).join(", ")}`);
  }
  await bootstrapSidecar(toolName, tool, target);
}

async function bootstrapSidecar(toolName, tool, target) {
  const asset = tool.assets[target];
  if (!asset) {
    throw new Error(`Unsupported ${toolName} sidecar target '${target}'. Supported: ${Object.keys(tool.assets).join(", ")}`);
  }

  const url = `${tool.releaseBaseUrl}/${asset.archive}`;
  const tempRoot = await mkdtemp(join(tmpdir(), `assistant-${toolName}-${target}-`));
  const archivePath = join(tempRoot, asset.archive);
  const extractDir = join(tempRoot, "extract");
  const sidecarName = `${tool.outputBase}-${target}${target.includes("windows") ? ".exe" : ""}`;
  const outputPath = join(outputDir, sidecarName);

  try {
    await mkdir(extractDir, { recursive: true });
    console.log(`[hermes-sidecar] download ${url}`);
    await download(url, archivePath);
    await verifySha256(archivePath, asset.sha256);
    await extractArchive(archivePath, extractDir);
    const extractedBinary = await findExtractedBinary(extractDir, asset.binary);
    await copyFile(extractedBinary, outputPath);
    if (!target.includes("windows")) {
      await chmod(outputPath, 0o755);
    }
    console.log(`[hermes-sidecar] wrote ${outputPath}`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

function detectHostTarget() {
  const direct = spawnSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" });
  if (direct.status === 0 && direct.stdout.trim()) {
    return direct.stdout.trim();
  }
  const fallback = spawnSync("rustc", ["-Vv"], { encoding: "utf8" });
  const hostLine = fallback.stdout.split(/\r?\n/).find((line) => line.startsWith("host:"));
  if (!hostLine) {
    throw new Error("Unable to detect Rust host target; pass --target=<triple>.");
  }
  return hostLine.split(":")[1].trim();
}

async function download(url, destination) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }
  await new Promise((resolvePromise, rejectPromise) => {
    const file = createWriteStream(destination);
    file.on("finish", resolvePromise);
    file.on("error", rejectPromise);
    response.body.pipeTo(new WritableStream({
      write(chunk) {
        file.write(Buffer.from(chunk));
      },
      close() {
        file.end();
      },
      abort(error) {
        file.destroy(error);
      },
    })).catch(rejectPromise);
  });
}

async function verifySha256(path, expected) {
  const hash = createHash("sha256");
  hash.update(await readFile(path));
  const actual = hash.digest("hex");
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${basename(path)}: expected ${expected}, got ${actual}`);
  }
}

async function extractArchive(archivePath, extractDir) {
  if (archivePath.endsWith(".zip")) {
    if (process.platform === "win32") {
      await run("tar.exe", ["-xf", archivePath, "-C", extractDir]);
      return;
    }
    await run("python3", ["-m", "zipfile", "-e", archivePath, extractDir]);
    return;
  }
  await run("tar", ["-xzf", archivePath, "-C", extractDir]);
}

async function findExtractedBinary(root, name) {
  const entries = await import("node:fs/promises").then((fs) => fs.readdir(root, { withFileTypes: true }));
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = await findExtractedBinary(path, name).catch(() => null);
      if (found) {
        return found;
      }
    } else if (entry.isFile() && entry.name === name) {
      return path;
    }
  }
  throw new Error(`Could not find ${name} inside extracted ${root}`);
}

async function run(command, args) {
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", rejectPromise);
    child.on("exit", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        rejectPromise(new Error(`${command} ${args.join(" ")} exited with ${code}`));
      }
    });
  });
}
