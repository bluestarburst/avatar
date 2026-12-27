/** Deterministic, idempotent patches for the generated (gitignored) iOS project. */

const entitlementsPathLine =
  "    entitlements:\n      path: assistant-mobile_iOS/assistant-mobile_iOS.entitlements\n";

// iOS 27 traps at launch unless the app adopts the scene lifecycle. tao's iOS
// backend registers TaoSceneDelegate for the "TaoScene" configuration.
const sceneManifest =
  "        UIApplicationSceneManifest:\n"
  + "          UIApplicationSupportsMultipleScenes: true\n"
  + "          UISceneConfigurations:\n"
  + "            UIWindowSceneSessionRoleApplication:\n"
  + "              - UISceneConfigurationName: TaoScene\n"
  + "                UISceneDelegateClassName: TaoSceneDelegate\n";

const workaroundBegin = "// BEGIN assistant tao-scene-workaround (apps/mobile/ios/tao-scene-workaround.mm)\n";
const workaroundEnd = "// END assistant tao-scene-workaround\n";

export function patchIosSceneManifest(next) {
  if (!next.includes("        UIApplicationSceneManifest:\n")) {
    const launchMarker = "        UILaunchStoryboardName: LaunchScreen\n";
    if (!next.includes(launchMarker)) {
      throw new Error("The generated iOS project no longer has the expected Info.plist properties.");
    }
    next = next.replace(launchMarker, launchMarker + sceneManifest);
  }
  return next;
}

export function patchIosProjectSpec(source, { developmentTeam, customDeepLinkScheme, universalLinkDomain }) {
  let next = source;
  const externalSourcePattern =
    /      - path: Externals\n(?:        excludes:\n          - "\*\*\/\*\.a"\n)*/;
  if (!externalSourcePattern.test(next)) {
    throw new Error("The generated iOS project no longer has the expected Externals source entry.");
  }
  next = next.replace(
    externalSourcePattern,
    "      - path: Externals\n        excludes:\n          - \"**/*.a\"\n",
  );
  next = patchIosSceneManifest(next);
  if (!next.includes(`CFBundleURLSchemes:\n              - ${customDeepLinkScheme}`)) {
    const versionLine = next.match(/^        CFBundleVersion: [^\n]+\n/m)?.[0];
    if (!versionLine) {
      throw new Error("The generated iOS project no longer has the expected Info.plist properties.");
    }
    next = next.replace(
      versionLine,
      `${versionLine}        CFBundleURLTypes:\n`
        + `          - CFBundleURLName: ${customDeepLinkScheme}\n`
        + "            CFBundleURLSchemes:\n"
        + `              - ${customDeepLinkScheme}\n`,
    );
  }
  next = mergeEntitlements(next, universalLinkDomain);
  if (!developmentTeam || !/^[A-Z0-9]{10}$/.test(developmentTeam)) {
    throw new Error(
      "Could not resolve an Apple development team. Set ASSISTANT_IOS_DEVELOPMENT_TEAM.",
    );
  }
  if (!next.includes("        DEVELOPMENT_TEAM:")) {
    const settingsMarker = "        VALID_ARCHS: arm64 \n";
    if (!next.includes(settingsMarker)) {
      throw new Error("The generated iOS project no longer has the expected target settings.");
    }
    next = next.replace(
      settingsMarker,
      `${settingsMarker}        DEVELOPMENT_TEAM: ${developmentTeam}\n        CODE_SIGN_STYLE: Automatic\n`,
    );
  }
  if (!next.includes("        CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION: YES")) {
    const signingMarker = "        CODE_SIGN_STYLE: Automatic\n";
    if (!next.includes(signingMarker)) {
      throw new Error("The generated iOS project no longer has the expected signing settings.");
    }
    // Xcode 26 can report an entitlements rewrite while Tauri's generated
    // project is preparing the signed debug product. This relaxation is scoped
    // to the physical-device debug script, which still rejects an app whose
    // final signature lacks the required domain.
    next = next.replace(
      signingMarker,
      `${signingMarker}        CODE_SIGN_ALLOW_ENTITLEMENTS_MODIFICATION: YES\n`,
    );
  }
  // xcodegen expands ${FORCE_COLOR} at generation time when the env has
  // FORCE_COLOR=0, baking a literal "0" into the Rust build script as a fake
  // arch ("{arch} isn't a known arch"). Drop it; color is optional.
  next = next.replace(
    / --configuration \$\{CONFIGURATION:\?\} \$\{FORCE_COLOR\} \$\{ARCHS:\?\}/g,
    " --configuration ${CONFIGURATION:?} ${ARCHS:?}",
  );
  next = next.replace(
    / --configuration \$\{CONFIGURATION:\?\} 0 \$\{ARCHS:\?\}/g,
    " --configuration ${CONFIGURATION:?} ${ARCHS:?}",
  );
  return next;
}

/**
 * Collapse every `properties:` mapping under the entitlements declaration into
 * one, so that this script and prepare-ios-native-auth.mjs can run in either
 * order without producing a duplicate YAML key, and ensure the universal-link
 * domain is present.
 */
function mergeEntitlements(source, universalLinkDomain) {
  const start = source.indexOf(entitlementsPathLine);
  if (start < 0) {
    throw new Error("The generated iOS project no longer has the expected entitlements declaration.");
  }
  const bodyStart = start + entitlementsPathLine.length;
  const lines = source.slice(bodyStart).split("\n");
  const entries = new Map();
  let current;
  let consumed = 0;
  for (const line of lines) {
    if (line === "      properties:") {
      current = undefined;
    } else if (/^        [^ ]/.test(line)) {
      const key = line.trim().split(":")[0];
      current = entries.get(key) ?? { head: line, items: [] };
      entries.set(key, current);
    } else if (/^         /.test(line) && current) {
      if (!current.items.includes(line)) current.items.push(line);
    } else {
      break;
    }
    consumed += line.length + 1;
  }
  const domainsKey = "com.apple.developer.associated-domains";
  const domains = entries.get(domainsKey) ?? { head: `        ${domainsKey}:`, items: [] };
  const domainLine = `          - ${universalLinkDomain}`;
  if (!domains.items.includes(domainLine)) domains.items.push(domainLine);
  entries.set(domainsKey, domains);
  const merged = ["      properties:"];
  for (const { head, items } of entries.values()) merged.push(head, ...items);
  return source.slice(0, bodyStart) + merged.join("\n") + "\n" + source.slice(bodyStart + consumed);
}

export const IOS_MICROPHONE_USAGE =
  "Talk with Avatar in a voice call or transcribe push-to-talk messages. Call audio is sent securely to your selected host for local transcription.";

/**
 * xcodegen writes Info.plist from project.yml, so native calling's keys live in
 * the spec: TCC aborts the app on its first capture without a microphone purpose
 * string, and CallKit refuses the call provider without the VoIP background mode.
 */
export function patchIosCallInfo(source, microphoneUsage = IOS_MICROPHONE_USAGE) {
  const next = source
    .replace(/^        NSMicrophoneUsageDescription:[^\n]*\n/gm, "")
    .replace(/^        UIBackgroundModes:\n(?:          - [^\n]+\n)*/gm, "");
  const versionLine = next.match(/^        CFBundleVersion: [^\n]+\n/m)?.[0];
  if (!versionLine) throw new Error("The generated iOS project no longer has the expected Info.plist properties.");
  return next.replace(
    versionLine,
    `${versionLine}        NSMicrophoneUsageDescription: ${JSON.stringify(microphoneUsage)}\n`
      + "        UIBackgroundModes:\n          - voip\n          - audio\n",
  );
}

/** Files brought from a computer land in the app's folder, which the Files app shows with these keys. */
export function patchIosFilesInfo(source) {
  const next = source.replace(/^        (?:UIFileSharingEnabled|LSSupportsOpeningDocumentsInPlace):[^\n]*\n/gm, "");
  const versionLine = next.match(/^        CFBundleVersion: [^\n]+\n/m)?.[0];
  if (!versionLine) throw new Error("The generated iOS project no longer has the expected Info.plist properties.");
  return next.replace(versionLine, `${versionLine}        UIFileSharingEnabled: true\n        LSSupportsOpeningDocumentsInPlace: true\n`);
}

/** OpenRTC's network stack uses libresolv, which Tauri's `frameworks` setting cannot name. */
export function patchIosSystemLibraries(source) {
  const next = source.replace(/^      - sdk: libresolv\.tbd\n/gm, "");
  const marker = "      - sdk: Security.framework\n";
  if (!next.includes(marker)) throw new Error("The generated iOS project no longer has the expected system framework list.");
  return next.replace(marker, `${marker}      - sdk: libresolv.tbd\n`);
}

/** Splice the committed tao scene workaround into Tauri's generated main.mm. */
export function patchIosMainSource(source, workaround) {
  const block = workaroundBegin + workaround.replace(/\n*$/, "\n") + workaroundEnd;
  const existing = source.indexOf(workaroundBegin);
  if (existing >= 0) {
    const end = source.indexOf(workaroundEnd, existing);
    if (end < 0) throw new Error("The generated iOS main.mm has an unterminated tao scene workaround.");
    return source.slice(0, existing) + block + source.slice(end + workaroundEnd.length);
  }
  const marker = "#include \"bindings/bindings.h\"\n";
  if (!source.includes(marker) || !source.includes("ffi::start_app();")) {
    throw new Error("The generated iOS main.mm no longer has the expected Tauri entry point.");
  }
  return source.replace(marker, `${marker}\n${block}`);
}
