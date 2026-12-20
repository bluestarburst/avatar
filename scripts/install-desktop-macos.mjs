#!/usr/bin/env node
/**
 * Install a validated release Avatar.app into /Applications.
 * Usage:
 *   pnpm desktop:install:macos -- <path/to/target/release/bundle/macos/Avatar.app>
 *   pnpm desktop:install:macos -- --from-workspace
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  desktopInstallRefusals,
  formatDesktopInstallRefusal,
} from "./lib/desktop-install-guard.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const fromWorkspace = args.includes("--from-workspace");
const sourceArg = args.find((arg) => arg !== "--from-workspace");
const sourceApp = resolve(
  sourceArg
    ?? (fromWorkspace
      ? join(
        assistantRoot,
        "apps/desktop/src-tauri/target/release/bundle/macos/Avatar.app",
      )
      : ""),
);
const destApp = "/Applications/Avatar.app";

function binaryHaystack(path) {
  if (!existsSync(path)) return "";
  // Sample the start of the binary; keys are baked as rustc-env strings.
  const size = Math.min(statSync(path).size, 8 * 1024 * 1024);
  return execFileSync("/usr/bin/strings", ["-n", "10", path], {
    encoding: "utf8",
    maxBuffer: size,
  });
}

if (process.platform !== "darwin") {
  throw new Error("desktop:install:macos is only for macOS.");
}

const assistantDesktop = join(sourceApp, "Contents/MacOS/assistant-desktop");
const avatarCli = join(sourceApp, "Contents/MacOS/avatar");
const reasons = desktopInstallRefusals({
  sourceApp,
  destApp,
  hasAssistantDesktop: existsSync(assistantDesktop),
  hasAvatarCli: existsSync(avatarCli),
  binaryHaystack: existsSync(assistantDesktop) ? binaryHaystack(assistantDesktop) : "",
});
if (reasons.length) {
  console.error(formatDesktopInstallRefusal(reasons));
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
if (existsSync(destApp)) {
  const backup = `${destApp}.before-install-${stamp}`;
  console.log(`Backing up ${destApp} -> ${backup}`);
  execFileSync("ditto", [destApp, backup], { stdio: "inherit" });
}

console.log(`Installing ${sourceApp} -> ${destApp}`);
execFileSync("/bin/rm", ["-rf", destApp], { stdio: "inherit" });
execFileSync("ditto", [sourceApp, destApp], { stdio: "inherit" });

let commit = "unknown";
try {
  commit = execFileSync("git", ["-C", assistantRoot, "rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
  }).trim();
} catch {
  // Worktree without git is still installable when the bundle path was passed.
}
const resources = join(destApp, "Contents/Resources");
mkdirSync(resources, { recursive: true });
writeFileSync(
  join(resources, "install-info.txt"),
  [
    `commit=${commit}`,
    `installed_at=${stamp}`,
    `source=${sourceApp}`,
    `host=${homedir()}`,
    "",
  ].join("\n"),
  "utf8",
);
writeFileSync(join(resources, "BUILD_COMMIT.txt"), `${commit}\n`, "utf8");
console.log(`Installed Avatar ${commit} to ${destApp}`);
console.log("Quit any running Avatar, then open /Applications/Avatar.app and confirm the UI loads.");
