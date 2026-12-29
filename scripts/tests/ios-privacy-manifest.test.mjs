import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { addIosPrivacyManifest, IOS_PRIVACY_MANIFEST } from "../lib/ios-privacy-manifest.mjs";

test("bundles the privacy manifest once, before the Externals sources both prepare scripts rewrite", () => {
  const spec = "    sources:\n      - path: Sources\n      - path: Externals\n      - path: assistant-mobile_iOS\n";
  const once = addIosPrivacyManifest(spec);
  assert.equal(addIosPrivacyManifest(once), once);
  assert.match(once, /PrivacyInfo\.xcprivacy\n        buildPhase: resources\n      - path: Externals\n/u);
  assert.throws(() => addIosPrivacyManifest("sources: []"), /source list/u);
  assert.match(readFileSync(IOS_PRIVACY_MANIFEST, "utf8"), /<key>NSPrivacyTracking<\/key>\s*<false\/>/u);
});

test("the 1024px App Store icon has no alpha channel, which App Store Connect rejects", () => {
  for (const app of ["desktop", "mobile"]) {
    const png = readFileSync(new URL(`../../apps/${app}/src-tauri/icons/ios/AppIcon-512@2x.png`, import.meta.url));
    assert.equal(png.readUInt32BE(16), 1024, app);
    assert.equal(png[25], 2, `${app}: PNG color type must be RGB`);
  }
});
