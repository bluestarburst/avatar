// Adds the committed privacy manifest to the generated (gitignored) iOS project.
import { fileURLToPath } from "node:url";

export const IOS_PRIVACY_MANIFEST = fileURLToPath(new URL("../../apps/mobile/ios/PrivacyInfo.xcprivacy", import.meta.url));
// xcodegen resolves this from apps/mobile/src-tauri/gen/apple/project.yml.
const entry = "      - path: ../../../ios/PrivacyInfo.xcprivacy\n        buildPhase: resources\n";

export function addIosPrivacyManifest(spec) {
  if (spec.includes(entry)) return spec;
  const marker = "      - path: Externals\n";
  if (!spec.includes(marker)) throw new Error("The generated iOS project no longer has the expected source list.");
  return spec.replace(marker, entry + marker);
}
