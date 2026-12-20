#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { resolveHermesSmallModel, resolveManagedHermesBinary } from "./lib/hermes-small-model.mjs";

const model = resolveHermesSmallModel(process.argv.slice(2), process.env);
const appData = process.env.ASSISTANT_DESKTOP_APP_DATA?.trim() || defaultAppData();
const hermesHome = join(appData, "hermes", "home");
const { binary: hermes, version: activeVersion } = resolveManagedHermesBinary(appData);

if (!existsSync(hermes)) throw new Error(`Managed Hermes executable is missing: ${hermes}`);
const versionOutput = await run(hermes, ["--version"]);
const executableVersion = versionOutput.match(/Hermes Agent v?(\d+\.\d+\.\d+)/i)?.[1];
if (!executableVersion || (activeVersion && executableVersion !== activeVersion)) {
  throw new Error(`Active Hermes release version mismatch: record=${activeVersion ?? "legacy"}, executable=${executableVersion ?? "unknown"}.`);
}

const metadata = await run("ollama", ["show", model]);
for (const required of ["Capabilities", "completion", "tools", "context length"]) {
  if (!metadata.toLowerCase().includes(required.toLowerCase())) {
    throw new Error(`${model} is not eligible for the Hermes test lane: Ollama metadata lacks '${required}'.`);
  }
}

// Keep the probe short and alphanumeric. The 0.8B default can truncate a long
// arbitrary marker; this lane proves the managed Hermes/Ollama path and a
// simple exact response, not long-token copying ability.
const marker = "OK";
const response = await run(hermes, [
  "--provider", "ollama",
  "--model", model,
  "--safe-mode",
  "-z", `Return exactly ${marker} with no punctuation or spaces.`,
], {
  ...process.env,
  HERMES_HOME: hermesHome,
  HERMES_INFERENCE_PROVIDER: "ollama",
  HERMES_INFERENCE_MODEL: model,
});
if (response.trim() !== marker) {
  throw new Error(`Hermes small-model response mismatch. Expected '${marker}', received '${response.trim().slice(0, 200)}'.`);
}

process.stdout.write(`${JSON.stringify({ ok: true, model, hermesVersion: executableVersion, hermesHome, response: response.trim() })}\n`);

function defaultAppData() {
  const root = platform() === "darwin"
    ? join(homedir(), "Library", "Application Support")
    : platform() === "win32"
      ? (process.env.APPDATA || join(homedir(), "AppData", "Roaming"))
      : (process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"));
  const avatarDir = join(root, "app.openrtc.avatar.desktop");
  return existsSync(avatarDir) ? avatarDir : join(root, "app.openrtc.assistant.desktop");
}

function run(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} timed out.`));
    }, 120_000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited ${code}: ${stderr.slice(-2000)}`));
    });
  });
}
