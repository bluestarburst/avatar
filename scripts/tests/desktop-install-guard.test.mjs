import assert from "node:assert/strict";
import test from "node:test";
import {
  desktopInstallRefusals,
  formatDesktopInstallRefusal,
  isNotarizedAvatar,
} from "../lib/desktop-install-guard.mjs";

const release = "/tmp/wt/apps/desktop/src-tauri/target/release/bundle/macos/Avatar.app";
const ok = {
  sourceApp: release,
  destApp: "/Applications/Avatar.app",
  hasAssistantDesktop: true,
  hasAvatarCli: true,
  binaryHaystack: "/index.html/assets/desktopEntry-DUWiHMWz.js pk_live_378b0873555d7a074906144a5437a336ebcec7bb",
};

test("a complete release bundle is allowed into Applications", () => {
  assert.deepEqual(desktopInstallRefusals(ok), []);
});

test("the notarized app from a mounted DMG is allowed, other apps there are not", () => {
  const sourceApp = "/Volumes/Avatar/Avatar.app";
  assert.deepEqual(desktopInstallRefusals({ ...ok, sourceApp, notarized: true }), []);
  assert.match(desktopInstallRefusals({ ...ok, sourceApp }).join("\n"), /Only a release bundle/u);
  const gatekeeper = `${sourceApp}: accepted\nsource=Notarized Developer ID\n`;
  const signature = "Identifier=app.openrtc.avatar.desktop\nTeamIdentifier=X\n";
  assert.equal(isNotarizedAvatar(gatekeeper, signature), true);
  assert.equal(isNotarizedAvatar(gatekeeper, "Identifier=app.openrtc.avatar.desktop.dev\n"), false);
  assert.equal(isNotarizedAvatar(`${sourceApp}: rejected\nsource=Unnotarized Developer ID\n`, signature), false);
});

test("debug bundles and MacOS-only copies are refused", () => {
  assert.match(
    desktopInstallRefusals({
      ...ok,
      sourceApp: "/tmp/wt/apps/desktop/src-tauri/target/debug/bundle/macos/Avatar.app",
    }).join("\n"),
    /Only a release bundle/u,
  );
  assert.match(
    desktopInstallRefusals({
      ...ok,
      sourceApp: "/tmp/wt/apps/desktop/src-tauri/target/debug/bundle/macos/Avatar Dev.app",
    }).join("\n"),
    /Only a release bundle/u,
  );
  assert.match(
    desktopInstallRefusals({
      ...ok,
      binaryHaystack: "pk_live_378b0873555d7a074906144a5437a336ebcec7bb /index.html",
    }).join("\n"),
    /no embedded frontend/u,
  );
  assert.match(
    desktopInstallRefusals({
      ...ok,
      binaryHaystack: "pk_live_pk VITE_OPENRTC_API_KEY",
    }).join("\n"),
    /OpenRTC key/u,
  );
  assert.match(formatDesktopInstallRefusal(["x"]), /Refusing to install Avatar/u);
});
