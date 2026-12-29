import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { syncIosAppIcons } from "./lib/ios-app-icons.mjs";
import { addIosPrivacyManifest } from "./lib/ios-privacy-manifest.mjs";
import { addIosPublicKey } from "./lib/ios-public-key.mjs";
import { patchIosCallInfo, patchIosFilesInfo } from "./ios-generated-project.mjs";

// Tauri regenerates gen/apple; keep the Firebase iOS OAuth URL scheme and
// Sign in with Apple entitlement in the Xcode project for every local build.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const apple = join(root, "apps/mobile/src-tauri/gen/apple");
const spec = join(apple, "project.yml");
// The iOS OAuth client of the Firebase project this build signs in to.
const clientId = process.env.AVATAR_IOS_GOOGLE_CLIENT_ID?.trim();
if (clientId && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) {
  throw new Error("AVATAR_IOS_GOOGLE_CLIENT_ID must be an iOS OAuth client ID.");
}
if (!clientId) console.warn("AVATAR_IOS_GOOGLE_CLIENT_ID is not set, so this build has no Google sign-in.");
const publicKey = process.env.VITE_OPENRTC_API_KEY?.trim();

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
if (clientId) addAfter(versionLine, `        GIDClientID: "${clientId}"\n`);
project = patchIosFilesInfo(patchIosCallInfo(project));
if (!project.includes("        CFBundleURLTypes:")) {
  addAfter(versionLine,
    "        CFBundleURLTypes:\n"
      + "          - CFBundleURLName: openrtc-avatar\n"
      + "            CFBundleURLSchemes:\n"
      + "              - openrtc-avatar\n"
      + "              - openrtc-assistant\n");
}
if (clientId) {
  addAfter("              - openrtc-avatar\n",
    `              - com.googleusercontent.apps.${clientId.slice(0, -".apps.googleusercontent.com".length)}\n`);
}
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
if (publicKey) project = addIosPublicKey(project, publicKey);
project = addIosPrivacyManifest(project);
writeFileSync(spec, project);
syncIosAppIcons();
execFileSync("xcodegen", ["generate", "--spec", spec], { cwd: apple, stdio: "inherit" });
