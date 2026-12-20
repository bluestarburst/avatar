#!/usr/bin/env node
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopDebugPlan } from "./lib/desktop-debug-plan.mjs";
import {
  competingDesktopHostMessage,
  findCompetingDesktopHosts,
} from "./lib/desktop-host-process-guard.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const env = {
  ...loadEnv(join(assistantRoot, ".env")),
  ...process.env,
};
const credentialDirectory = resolve(
  env.ASSISTANT_DEV_CREDENTIAL_DIR
    ?? join(homedir(), ".openrtc-assistant", "debug-credentials"),
);
mkdirSync(credentialDirectory, { recursive: true, mode: 0o700 });
env.ASSISTANT_DEV_CREDENTIAL_DIR = credentialDirectory;
env.ASSISTANT_CTL_SOCKET ??= process.platform === "win32"
  ? "\\\\.\\pipe\\openrtc-avatar-dev-ctl"
  : join(credentialDirectory, "control.sock");
assertNoCompetingDesktopHost();

const debugArguments = process.argv.slice(2);
const { build, bundleName, devArgs } = desktopDebugPlan(process.platform, debugArguments);
if (build) {
  execFileSync("pnpm", build, { cwd: assistantRoot, env, stdio: "inherit" });
}
const bundledExecutable = join(
  assistantRoot,
  "apps",
  "desktop",
  "src-tauri",
  "target",
  "debug",
  "bundle",
  "macos",
  bundleName ?? "Avatar.app",
  "Contents",
  "MacOS",
  "assistant-desktop",
);
if (bundleName && !existsSync(bundledExecutable)) {
  throw new Error(
    "The debug app bundle does not exist. Run "
    + "`pnpm debug:desktop:native` first on macOS.",
  );
}

// pnpm.cmd cannot be spawned directly on Windows. Keep JSON arguments out of a shell.
const cli = process.env.npm_execpath;
const child = spawn(
  bundleName ? bundledExecutable : cli ? process.execPath : "pnpm",
  bundleName
    ? []
    : [
      ...(cli ? [cli] : []),
      "--dir",
      assistantRoot,
      "--filter",
      "@assistant/desktop",
      "exec",
      "tauri",
      "dev",
      ...devArgs,
    ],
  {
    cwd: assistantRoot,
    env,
    stdio: "inherit",
  },
);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => {
  process.exitCode = signal ? 1 : (code ?? 1);
});
child.on("error", (error) => {
  console.error(`[desktop-native-debug] ${error.message}`);
  process.exitCode = 1;
});

function loadEnv(filePath) {
  if (!existsSync(filePath)) return {};
  const values = {};
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith("\"") && value.endsWith("\""))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function assertNoCompetingDesktopHost() {
  if (process.platform !== "darwin") return;
  const processes = execFileSync(
    "/bin/ps",
    ["-ax", "-o", "pid=,comm="],
    { encoding: "utf8" },
  );
  const competing = findCompetingDesktopHosts(processes);
  if (competing.length === 0) return;
  throw new Error(competingDesktopHostMessage(competing));
}
