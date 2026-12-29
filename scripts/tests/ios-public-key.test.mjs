import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { addIosPublicKey } from "../lib/ios-public-key.mjs";

test("carries the publishable key into Xcode build settings, replacing a stale one", () => {
  const spec = "      base:\n        ENABLE_BITCODE: false\n        ARCHS: [arm64]\n";
  const once = addIosPublicKey(spec, "pk_test_old");
  assert.equal(addIosPublicKey(once, "pk_live_new"), '      base:\n        ENABLE_BITCODE: false\n        VITE_OPENRTC_API_KEY: "pk_live_new"\n        ARCHS: [arm64]\n');
  assert.throws(() => addIosPublicKey(spec, "sk_live_secret"), /publishable/u);
  assert.throws(() => addIosPublicKey("settings: {}\n", "pk_live_new"), /ENABLE_BITCODE/u);
});

test("the App Store prepare script requires the key; without it the app crashes at launch", () => {
  const release = readFileSync(new URL("../prepare-avatar-ios.mjs", import.meta.url), "utf8");
  assert.match(release, /project=addIosPublicKey\(project,process\.env\.VITE_OPENRTC_API_KEY\?\.trim\(\)\?\?''\);[^]*writeFileSync\(spec,project\)/u);
});
