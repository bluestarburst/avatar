import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { IOS_MICROPHONE_USAGE, patchIosCallActivity, patchIosCallInfo, patchIosFilesInfo, patchIosMainSource, patchIosSceneManifest, patchIosProjectSpec, patchIosSystemLibraries } from "../ios-generated-project.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const options = {
  developmentTeam: "ABCDE12345",
  customDeepLinkScheme: "openrtc-avatar",
  universalLinkDomain: "applinks:openrtc.app",
};

// The relevant slice of what `tauri ios init --ci` generates for this app.
const freshSpec = [
  "    sources:",
  "      - path: Sources",
  "      - path: Externals",
  "      - path: assistant-mobile_iOS",
  "    info:",
  "      path: assistant-mobile_iOS/Info.plist",
  "      properties:",
  "        LSRequiresIPhoneOS: true",
  "        UILaunchStoryboardName: LaunchScreen",
  "        UIRequiredDeviceCapabilities: [arm64, metal]",
  "        CFBundleShortVersionString: 0.1.0",
  "        CFBundleVersion: \"0.1.0\"",
  "    entitlements:",
  "      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements",
  "    scheme:",
  "      environmentVariables:",
  "        RUST_LOG: info",
  "    settings:",
  "      base:",
  "        VALID_ARCHS: arm64 ",
  "        ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES: true",
  "",
].join("\n");

const freshMain = "#include \"bindings/bindings.h\"\n\nint main(int argc, char * argv[]) {\n\tffi::start_app();\n\treturn 0;\n}\n";

function entitlementsBlock(spec) {
  return spec.slice(spec.indexOf("    entitlements:\n"), spec.indexOf("    scheme:\n"));
}

test("physical iOS debug build verifies the signed deep-link packaging", async () => {
  const installer = await readFile(
    resolve(assistantRoot, "scripts", "ios-device-debug-build.mjs"),
    "utf8",
  );
  assert.match(installer, /verifyDeepLinkPackaging\(app\)/u);
  assert.match(installer, /codesign",\s*\["-d", "--entitlements", ":-", app\]/u);
  assert.match(installer, /if \(!entitlements\.includes\(universalLinkDomain\)\)/u);
});

test("generated iOS project patch drops baked FORCE_COLOR arch args", () => {
  const withForceColor = freshSpec.replace(
    "    settings:\n",
    "    preBuildScripts:\n"
      + "      - script: pnpm tauri ios xcode-script -v --platform ${PLATFORM_DISPLAY_NAME:?} --sdk-root ${SDKROOT:?} --framework-search-paths \"${FRAMEWORK_SEARCH_PATHS:?}\" --header-search-paths \"${HEADER_SEARCH_PATHS:?}\" --gcc-preprocessor-definitions \"${GCC_PREPROCESSOR_DEFINITIONS:-}\" --configuration ${CONFIGURATION:?} ${FORCE_COLOR} ${ARCHS:?}\n"
      + "        name: Build Rust Code\n"
      + "    settings:\n",
  );
  const patched = patchIosProjectSpec(withForceColor, options);
  assert.match(patched, /--configuration \$\{CONFIGURATION:\?\} \$\{ARCHS:\?\}/u);
  assert.doesNotMatch(patched, /\$\{FORCE_COLOR\}/u);
  assert.doesNotMatch(patched, /--configuration \$\{CONFIGURATION:\?\} 0 \$\{ARCHS:\?\}/u);
});

test("generated iOS project patch adopts the TaoScene lifecycle and is idempotent", () => {
  const once = patchIosProjectSpec(freshSpec, options);
  assert.equal(patchIosProjectSpec(once, options), once);
  assert.match(
    once,
    /UILaunchStoryboardName: LaunchScreen\n        UIApplicationSceneManifest:\n[^]*UISceneConfigurationName: TaoScene\n                UISceneDelegateClassName: TaoSceneDelegate\n/u,
  );
  assert.match(once, /CFBundleURLSchemes:\n              - openrtc-avatar\n/u);
  assert.match(once, /CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION: YES/u);
  assert.equal(
    entitlementsBlock(once),
    "    entitlements:\n      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements\n"
      + "      properties:\n"
      + "        com.apple.developer.associated-domains:\n"
      + "          - applinks:openrtc.app\n",
  );
});

test("generated iOS entitlements merge into one properties mapping in either patch order", () => {
  // prepare-ios-native-auth.mjs may have run first, or an older run may have
  // left a duplicate `properties:` key behind.
  const authFirst = freshSpec.replace(
    "assistant-mobile_iOS.entitlements\n",
    "assistant-mobile_iOS.entitlements\n"
      + "      properties:\n"
      + "        com.apple.developer.applesignin: [Default]\n"
      + "      properties:\n"
      + "        com.apple.developer.associated-domains:\n"
      + "          - applinks:openrtc.app\n",
  );
  const patched = patchIosProjectSpec(authFirst, options);
  assert.equal(patchIosProjectSpec(patched, options), patched);
  assert.equal(
    entitlementsBlock(patched),
    "    entitlements:\n      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements\n"
      + "      properties:\n"
      + "        com.apple.developer.applesignin: [Default]\n"
      + "        com.apple.developer.associated-domains:\n"
      + "          - applinks:openrtc.app\n",
  );
});

test("generated iOS Info.plist declares the microphone purpose and CallKit's VoIP mode exactly once", () => {
  // Without these the first call aborts in TCC, and callservicesd refuses the CallKit provider.
  const stale = freshSpec.replace(
    "        CFBundleVersion: \"0.1.0\"\n",
    "        CFBundleVersion: \"0.1.0\"\n        NSMicrophoneUsageDescription: \"old text\"\n",
  );
  const once = patchIosCallInfo(stale);
  assert.equal(patchIosCallInfo(once), once);
  assert.equal(once.split("NSMicrophoneUsageDescription:").length, 2);
  assert.ok(once.includes(`        NSMicrophoneUsageDescription: ${JSON.stringify(IOS_MICROPHONE_USAGE)}\n`));
  assert.match(once, /        UIBackgroundModes:\n          - voip\n          - audio\n/u);
  assert.doesNotMatch(once, /old text/u);
});

test("both iOS prepare scripts apply the call Info.plist keys to the spec xcodegen builds from", async () => {
  for (const script of ["prepare-ios-native-auth.mjs", "prepare-avatar-ios.mjs"]) {
    const source = await readFile(resolve(assistantRoot, "scripts", script), "utf8");
    assert.match(source, /patchIosFilesInfo\(patchIosCallInfo\(project\)\)/u, script);
  }
});

test("generated iOS Info.plist shows the app's folder in the Files app exactly once", () => {
  const once = patchIosFilesInfo(freshSpec);
  assert.equal(patchIosFilesInfo(once), once);
  assert.match(once, /        UIFileSharingEnabled: true\n        LSSupportsOpeningDocumentsInPlace: true\n/u);
});

test("both iOS build routes link libresolv exactly once", async () => {
  // Without it the final link fails on OpenRTC's `_res_9_*` symbols.
  const spec = "    dependencies:\n      - framework: libapp.a\n      - sdk: Security.framework\n      - sdk: UIKit.framework\n";
  const once = patchIosSystemLibraries(spec);
  assert.equal(patchIosSystemLibraries(once), once);
  assert.match(once, /      - sdk: Security\.framework\n      - sdk: libresolv\.tbd\n      - sdk: UIKit\.framework\n/u);
  assert.throws(() => patchIosSystemLibraries("    dependencies:\n"), /system framework list/u);
  for (const script of ["prepare-mobile-llm.mjs", "prepare-avatar-ios.mjs"]) {
    assert.match(await readFile(resolve(assistantRoot, "scripts", script), "utf8"), /= ?patchIosSystemLibraries\(/u, script);
  }
});

test("generated iOS main.mm receives the committed tao scene workaround exactly once", async () => {
  const workaround = await readFile(
    resolve(assistantRoot, "apps", "mobile", "ios", "tao-scene-workaround.mm"),
    "utf8",
  );
  const once = patchIosMainSource(freshMain, workaround);
  assert.equal(patchIosMainSource(once, workaround), once);
  assert.equal(once.split("@implementation UISceneConfiguration (TaoSceneAutoreleaseFix)").length, 2);
  assert.ok(once.indexOf("TaoSceneAutoreleaseFix") < once.indexOf("int main("));
  assert.match(once, /ffi::start_app\(\);/u);
  assert.throws(() => patchIosMainSource("int main() {}\n", workaround), /expected Tauri entry point/u);
});

test("declares the universal link to Tauri, whose deep-link build step rewrites the entitlements", async () => {
  // Without an app link the plugin deletes associated domains on a fresh build, after the project patch added them.
  const config = JSON.parse(await readFile(resolve(assistantRoot, "apps/mobile/src-tauri/tauri.ios.conf.json"), "utf8"));
  const links = config.plugins["deep-link"].mobile.filter((entry) => entry.appLink !== false).map((entry) => `applinks:${entry.host}`);
  assert.deepEqual(links, [options.universalLinkDomain]);
});

test("release preparation applies the scene lifecycle without debug signing changes", async () => {
  const spec = patchIosSceneManifest(freshSpec);
  assert.equal(patchIosSceneManifest(spec), spec);
  assert.match(spec, /UISceneDelegateClassName: TaoSceneDelegate/u);
  assert.doesNotMatch(spec, /CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION/u);
  assert.throws(() => patchIosSceneManifest("missing launch section"), /Info.plist/u);
  const release = await readFile(resolve(assistantRoot, "scripts/prepare-avatar-ios.mjs"), "utf8");
  assert.match(release, /patchIosSceneManifest\(project\)[^]*patchIosMainSource\([^]*execFileSync\('xcodegen'/u);
});

test("the call panel's extension is added to the generated project exactly once and signed like the app", async () => {
  const app = `targets:\n  assistant-mobile_iOS:\n${freshSpec}`
    .replace("      base:\n", "      base:\n        PRODUCT_NAME: Avatar\n")
    .replace("    settings:\n", "    dependencies:\n      - sdk: Security.framework\n    settings:\n");
  const spec = `settingGroups:\n  app:\n    base:\n      PRODUCT_BUNDLE_IDENTIFIER: app.example.avatar\ntargetTemplates:\n  app:\n    sources:\n      - path: Sources\n${patchIosProjectSpec(app, options)}`;
  const once = patchIosCallActivity(spec);
  assert.equal(patchIosCallActivity(once), once);
  const [host, extension] = once.split("\n  AvatarCallActivity:\n");
  assert.match(host, /NSSupportsLiveActivities: true/u);
  // The app target compiles the panel, not Tauri's unused template of the same shape.
  const [template, target] = host.split("\ntargets:\n");
  assert.doesNotMatch(template, /CallActivity/u);
  assert.match(target, /      - path: CallActivity\/App\n      - path: CallActivity\/Shared\n/u);
  assert.match(host, /      - target: AvatarCallActivity\n/u);
  assert.match(extension, /type: app-extension/u);
  assert.match(extension, /PRODUCT_BUNDLE_IDENTIFIER: app\.example\.avatar\.call\n/u);
  assert.match(extension, /DEVELOPMENT_TEAM: ABCDE12345/u);
  assert.throws(() => patchIosCallActivity("targets:\n"), /call panel/u);
});
