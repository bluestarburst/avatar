import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { syncIosAppIcons } from "./lib/ios-app-icons.mjs";
import { patchIosCallInfo, patchIosFilesInfo } from "./ios-generated-project.mjs";

// Tauri regenerates gen/apple; keep the Firebase iOS OAuth URL scheme and
// Sign in with Apple entitlement in the Xcode project for every local build.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const apple = join(root, "apps/mobile/src-tauri/gen/apple");
const spec = join(apple, "project.yml");
const clientId = "624882169377-3mre9l207ttl01iaqurqhae720u1qh71.apps.googleusercontent.com";
const reversedClientId = `com.googleusercontent.apps.${clientId.slice(0, -".apps.googleusercontent.com".length)}`;
const publicKey = process.env.VITE_OPENRTC_API_KEY?.trim();
if (publicKey && !/^pk_(?:live|test)_[A-Za-z0-9_-]+$/.test(publicKey)) {
  throw new Error("VITE_OPENRTC_API_KEY must be an OpenRTC publishable app key.");
}

let project;
try {
  project = readFileSync(spec, "utf8");
} catch {
  throw new Error("Generate the iOS project with `tauri ios init --ci` before building.");
}

function addAfter(marker, addition) {
  if (project.includes(addition.trim())) return;
  if (!project.includes(marker)) throw new Error(`The generated iOS project changed: missing ${marker.trim()}`);
  project = project.replace(marker, marker + addition);
}

const versionLine = project.match(/^        CFBundleVersion: [^\n]+\n/m)?.[0];
if (!versionLine) throw new Error("The generated iOS project has no bundle version.");
addAfter(versionLine, `        GIDClientID: "${clientId}"\n`);
project = patchIosFilesInfo(patchIosCallInfo(project));
if (!project.includes("        CFBundleURLTypes:")) {
  addAfter(versionLine,
    "        CFBundleURLTypes:\n"
      + "          - CFBundleURLName: openrtc-avatar\n"
      + "            CFBundleURLSchemes:\n"
      + "              - openrtc-avatar\n"
      + "              - openrtc-assistant\n");
}
addAfter("              - openrtc-avatar\n", `              - ${reversedClientId}\n`);
const entitlements = "    entitlements:\n      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements\n";
if (!project.includes(entitlements + "      properties:\n")) {
  if (!project.includes(entitlements)) throw new Error("The generated iOS project has no entitlement section.");
  project = project.replace(entitlements, entitlements + "      properties:\n");
}
addAfter(
  "    entitlements:\n      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements\n      properties:\n",
  "        com.apple.developer.applesignin: [Default]\n",
);

// Static Rust archives must be link inputs, never bundled as resources.
project = project.replace(
  /      - path: Externals\n(?:        excludes:\n          - "\*\*\/\*\.a"\n)*/,
  '      - path: Externals\n        excludes:\n          - "**/*.a"\n',
);
// Xcode invokes the Rust build in a separate environment. Project build
// settings carry the same publishable key as Vite; never pass account tokens.
if (publicKey) {
  const setting = `        VITE_OPENRTC_API_KEY: "${publicKey}"\n`;
  if (/^        VITE_OPENRTC_API_KEY:.*\n/m.test(project)) {
    project = project.replace(/^        VITE_OPENRTC_API_KEY:.*\n/m, setting);
  } else {
    addAfter("        ENABLE_BITCODE: false\n", setting);
  }
}
writeFileSync(spec, project);
syncIosAppIcons();
execFileSync("xcodegen", ["generate", "--spec", spec], { cwd: apple, stdio: "inherit" });
