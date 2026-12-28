#!/usr/bin/env node
/**
 * Install a validated release Avatar.app into /Applications.
 * Usage:
 *   pnpm desktop:install:macos -- <path/to/target/release/bundle/macos/Avatar.app>
 *   pnpm desktop:install:macos -- --from-workspace
 *   pnpm desktop:install:macos -- /Volumes/Avatar/Avatar.app   (mounted public DMG)
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  desktopInstallRefusals,
  formatDesktopInstallRefusal,
  isNotarizedAvatar,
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

function signatureValid(app) {
  return spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]).status === 0;
}

function notarizedAvatar(app) {
  if (!existsSync(app) || !signatureValid(app)) return false;
  const gatekeeper = spawnSync("/usr/sbin/spctl", ["--assess", "--type", "execute", "-vv", app], { encoding: "utf8" });
  const signature = spawnSync("/usr/bin/codesign", ["-dv", app], { encoding: "utf8" });
  return gatekeeper.status === 0 && isNotarizedAvatar(gatekeeper.stderr, signature.stderr);
}

if (process.platform !== "darwin") {
  throw new Error("desktop:install:macos is only for macOS.");
}

const assistantDesktop = join(sourceApp, "Contents/MacOS/assistant-desktop");
const avatarCli = join(sourceApp, "Contents/MacOS/avatar");
const notarized = notarizedAvatar(sourceApp);
const reasons = desktopInstallRefusals({
  sourceApp,
  notarized,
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
const staged = `/Applications/.Avatar.app.installing-${stamp}`;
const backup = `${destApp}.before-install-${stamp}`;

console.log(`Copying ${sourceApp}`);
try {
  execFileSync("ditto", [sourceApp, staged], { stdio: "inherit" });
  // Local builds without a signing identity have no bundle signature to keep.
  if (signatureValid(sourceApp) && !signatureValid(staged)) {
    throw new Error("The copied app lost its signature. The installed app was not changed.");
  }
} catch (error) {
  rmSync(staged, { recursive: true, force: true });
  throw error;
}

const replacing = existsSync(destApp);
if (replacing) {
  console.log(`Backing up ${destApp} -> ${backup}`);
  renameSync(destApp, backup);
}
try {
  renameSync(staged, destApp);
} catch (error) {
  if (replacing) renameSync(backup, destApp);
  throw error;
}

const version = execFileSync(
  "/usr/bin/plutil",
  ["-extract", "CFBundleShortVersionString", "raw", join(destApp, "Contents/Info.plist")],
  { encoding: "utf8" },
).trim();
let commit = "";
if (!notarized) {
  try {
    commit = execFileSync("git", ["-C", dirname(sourceApp), "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
  } catch {
    // A bundle copied out of its checkout has no commit to record.
  }
}
// Never write inside the app: any added file breaks its signature.
const record = join(homedir(), "Library/Application Support/app.openrtc.avatar.desktop/install-info.txt");
mkdirSync(dirname(record), { recursive: true });
writeFileSync(
  record,
  [
    `version=${version}`,
    `commit=${commit || "unknown"}`,
    `notarized=${notarized}`,
    `installed_at=${stamp}`,
    `source=${sourceApp}`,
    "",
  ].join("\n"),
  "utf8",
);
console.log(`Installed Avatar ${version}${commit ? ` (${commit})` : ""} to ${destApp}`);
console.log(`Install record: ${record}`);
console.log("Quit any running Avatar, then open /Applications/Avatar.app and confirm the UI loads.");
