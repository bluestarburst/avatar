import { existsSync, readFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";

export function resolveHermesSmallModel(args = [], env = process.env) {
  const flagIndex = args.indexOf("--model");
  const flagValue = flagIndex >= 0 ? args[flagIndex + 1]?.trim() : "";
  const model = flagValue || env.HERMES_SMALL_MODEL?.trim() || "qwen3.5:0.8b";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) {
    throw new Error("Hermes test model contains unsupported characters.");
  }
  return model;
}

export function resolveManagedHermesBinary(appData, platformName = platform()) {
  const executable = platformName === "win32" ? "hermes.exe" : "hermes";
  const recordPath = join(appData, "hermes", "home", "managed-release.json");
  if (!existsSync(recordPath)) {
    return { binary: join(appData, "hermes", "bin", executable), version: null };
  }
  let record;
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8"));
  } catch (error) {
    throw new Error(`Active Hermes release record is invalid: ${error.message}`);
  }
  const version = record?.version;
  const tag = record?.tag;
  const installId = record?.install_id;
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error("Active Hermes release record has an invalid version or tag.");
  }
  if (installId == null) {
    return { binary: join(appData, "hermes", "bin", executable), version };
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(installId)) {
    throw new Error("Active Hermes release record has an invalid install ID.");
  }
  const binDirectory = platformName === "win32" ? "Scripts" : "bin";
  const binary = join(appData, "hermes", "releases", installId,
    `hermes-agent-${tag.slice(1)}`, "venv", binDirectory, executable);
  if (!existsSync(binary)) {
    throw new Error(`Active Hermes release executable is missing: ${binary}`);
  }
  return { binary, version };
}
