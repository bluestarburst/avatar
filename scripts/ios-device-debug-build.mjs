#!/usr/bin/env node
/** Build, install, and launch the explicitly instrumented iOS debug app. */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncIosCallActivity } from "./lib/ios-call-activity.mjs";
import { patchIosCallActivity, patchIosMainSource, patchIosProjectSpec } from "./ios-generated-project.mjs";

const root = new URL("..", import.meta.url).pathname;
const bundleId = "app.openrtc.avatar.mobile";
const customDeepLinkScheme = "openrtc-avatar";
const universalLinkDomain = "applinks:openrtc.app";
const ipa = join(root, "apps/mobile/src-tauri/gen/apple/build/arm64/Avatar.ipa");
const appleProjectDirectory = join(root, "apps/mobile/src-tauri/gen/apple");
const appleProjectSpec = join(appleProjectDirectory, "project.yml");
const appleMainSource = join(appleProjectDirectory, "Sources/assistant-mobile/main.mm");
const taoSceneWorkaround = join(root, "apps/mobile/ios/tao-scene-workaround.mm");

function resolveDevelopmentTeam() {
  const configured = process.env.ASSISTANT_IOS_DEVELOPMENT_TEAM?.trim();
  if (configured) return configured;
  const certificate = execFileSync(
    "security",
    ["find-certificate", "-c", "Apple Development", "-p"],
  );
  const subject = execFileSync(
    "openssl",
    ["x509", "-noout", "-subject"],
    { input: certificate, encoding: "utf8" },
  );
  return /\bOU=([A-Z0-9]{10})\b/.exec(subject)?.[1];
}

function prepareGeneratedIosProject() {
  if (!existsSync(appleProjectSpec)) {
    throw new Error(`Expected generated iOS project was not found: ${appleProjectSpec}`);
  }
  writeFileSync(appleProjectSpec, patchIosCallActivity(patchIosProjectSpec(readFileSync(appleProjectSpec, "utf8"), {
    developmentTeam: resolveDevelopmentTeam(),
    customDeepLinkScheme,
    universalLinkDomain,
  })));
  syncIosCallActivity();
  // tao 0.35.3 releases the scene configuration it hands to UIKit; remove this
  // splice with apps/mobile/ios/tao-scene-workaround.mm once tao is fixed.
  writeFileSync(appleMainSource, patchIosMainSource(
    readFileSync(appleMainSource, "utf8"),
    readFileSync(taoSceneWorkaround, "utf8"),
  ));
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", ...options });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`${command} exited with status ${code}`)));
  });
}

const udidIndex = process.argv.indexOf("--udid");
const udid = udidIndex >= 0 ? process.argv[udidIndex + 1] : undefined;
if (!udid || !/^[A-Za-z0-9-]+$/.test(udid)) {
  console.error("Usage: pnpm debug:ios:device:build -- --udid <device-udid>");
  process.exitCode = 2;
} else {
  prepareGeneratedIosProject();
  // Speech xcframeworks are required before swift-rs links the audio plugin.
  await run("node", ["scripts/prepare-mobile-speech.mjs", "--ios"]);
  // `tauri:ios init` prepares llama before gen/apple exists, so a fresh
  // project lacks the framework dependency until this idempotent patch runs.
  await run("node", ["scripts/prepare-mobile-llm.mjs", "--xcode"]);
  await run("xcodegen", ["generate", "--spec", appleProjectSpec], {
    cwd: appleProjectDirectory,
    // Prevent xcodegen from baking FORCE_COLOR=0 into the Rust build script.
    env: { ...process.env, FORCE_COLOR: "" },
  });
  const shimDir = await mkdtemp(join(tmpdir(), "assistant-swift-ios-shim-"));
  const shimPath = join(shimDir, "swift");
  const shimSource = join(root, "scripts", "swift-ios-xcode27-shim.sh");
  await run("cp", [shimSource, shimPath]);
  await run("chmod", ["+x", shimPath]);
  const team = resolveDevelopmentTeam() ?? process.env.APPLE_DEVELOPMENT_TEAM;
  await run("pnpm", ["--filter", "@assistant/mobile", "exec", "tauri", "ios", "build", "--features", "physical-device-debug", "--ci", "--target", "aarch64", "--export-method", "debugging"], {
    env: {
      ...process.env,
      VITE_ASSISTANT_DEVICE_DEBUG: "1",
      APPLE_DEVELOPMENT_TEAM: team,
      ASSISTANT_IOS_DEVELOPMENT_TEAM: team ?? process.env.ASSISTANT_IOS_DEVELOPMENT_TEAM,
      // Xcode 27 breaks swift-rs' -Xswiftc -target iOS path; prefer --triple via shim.
      PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      ASSISTANT_REAL_SWIFT: process.env.ASSISTANT_REAL_SWIFT ?? "/usr/bin/swift",
    },
  });
  if (!existsSync(ipa)) throw new Error(`Expected IPA was not produced: ${ipa}`);
  const extracted = await mkdtemp(join(tmpdir(), "assistant-ios-debug-"));
  await run("unzip", ["-q", ipa, "-d", extracted]);
  const app = join(extracted, "Payload", "Avatar.app");
  verifyDeepLinkPackaging(app);
  await run("xcrun", ["devicectl", "device", "install", "app", "--device", udid, app]);
  await run("xcrun", ["devicectl", "device", "process", "launch", "--device", udid, "--terminate-existing", bundleId]);
  console.log(JSON.stringify({ kind: "ios-device-debug-installed", udid, bundleId, ipa }));
}

function verifyDeepLinkPackaging(app) {
  const infoPlist = join(app, "Info.plist");
  const schemes = execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleURLTypes", infoPlist],
    { encoding: "utf8" },
  );
  if (!schemes.includes(customDeepLinkScheme)) {
    throw new Error(`The packaged iOS app does not register ${customDeepLinkScheme}://.`);
  }

  const entitlements = execFileSync(
    "codesign",
    ["-d", "--entitlements", ":-", app],
    { encoding: "utf8" },
  );
  if (!entitlements.includes(universalLinkDomain)) {
    throw new Error(`The packaged iOS app does not contain ${universalLinkDomain}.`);
  }
}
