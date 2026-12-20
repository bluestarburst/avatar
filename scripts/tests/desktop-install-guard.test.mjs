import assert from "node:assert/strict";
import test from "node:test";
import {
  desktopInstallRefusals,
  formatDesktopInstallRefusal,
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
