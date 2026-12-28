/**
 * Gates for replacing the macOS release install at /Applications/Avatar.app.
 * Agents must not overwrite that path with a debug bundle, a half-copied
 * Contents/MacOS tree, or a binary that never baked a real OpenRTC public key.
 */

const OPENRTC_KEY = /pk_(?:live|test)_[A-Za-z0-9]{20,}/u;
// Tauri embeds frontendDist in the executable, keyed by asset path. The bundle
// has no index.html file to look for.
const EMBEDDED_SCRIPT = /\/assets\/[\w.-]+-[\w-]{8}\.js/u;

/** Reads `spctl --assess -vv` and `codesign -dv` output for a published Avatar.app. */
export function isNotarizedAvatar(gatekeeper, signature) {
  return /^source=Notarized Developer ID$/mu.test(gatekeeper)
    && /^Identifier=app\.openrtc\.avatar\.desktop$/mu.test(signature);
}

/**
 * @param {{
 *   sourceApp: string,
 *   notarized?: boolean,
 *   destApp?: string,
 *   hasAssistantDesktop: boolean,
 *   hasAvatarCli: boolean,
 *   binaryHaystack?: string,
 * }} input
 * @returns {string[]} Refusal reasons. Empty means the install may proceed.
 */
export function desktopInstallRefusals(input) {
  const reasons = [];
  const source = String(input.sourceApp ?? "").replace(/\/+$/u, "");
  const dest = String(input.destApp ?? "/Applications/Avatar.app").replace(/\/+$/u, "");

  if (!source) {
    reasons.push("Pass the release Avatar.app path from target/release/bundle/macos/.");
  } else if (!input.notarized && !/\/release\/bundle\/macos\/Avatar\.app$/u.test(source)) {
    reasons.push(
      "Only a release bundle (…/target/release/bundle/macos/Avatar.app) or the "
      + "notarized Avatar.app from a public DMG may replace /Applications/Avatar.app. "
      + "Debug builds stay under target/debug as Avatar Dev.app via `pnpm debug:desktop:native`.",
    );
  }

  if (dest !== "/Applications/Avatar.app" && !dest.endsWith("/Applications/Avatar.app")) {
    reasons.push("Destination must be /Applications/Avatar.app (or an Applications/Avatar.app path).");
  }

  const haystack = input.binaryHaystack ?? "";
  if (!haystack.includes("/index.html") || !EMBEDDED_SCRIPT.test(haystack)) {
    reasons.push(
      "assistant-desktop has no embedded frontend (index.html and its scripts). "
      + "Run `pnpm --filter @assistant/desktop run build:app` then a release `tauri build`; "
      + "never copy only Contents/MacOS into Applications.",
    );
  }
  if (!input.hasAssistantDesktop) {
    reasons.push("The bundle is missing Contents/MacOS/assistant-desktop.");
  }
  if (!input.hasAvatarCli) {
    reasons.push("The bundle is missing Contents/MacOS/avatar.");
  }

  if (haystack && !OPENRTC_KEY.test(haystack)) {
    reasons.push(
      "assistant-desktop does not contain a baked pk_live_/pk_test_ OpenRTC key. "
      + "Symlink or provide the repo-root .env with VITE_OPENRTC_API_KEY, then rebuild release.",
    );
  }

  return [...new Set(reasons)];
}

export function formatDesktopInstallRefusal(reasons) {
  return (
    "Refusing to install Avatar to Applications:\n"
    + reasons.map((reason) => `- ${reason}`).join("\n")
  );
}
