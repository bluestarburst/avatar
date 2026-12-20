import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { syncIosAppIcons } from "../lib/ios-app-icons.mjs";

test("replaces Tauri's placeholder AppIcon images with the committed Avatar icons", () => {
  const dir = mkdtempSync(join(tmpdir(), "ios-app-icons-"));
  const icons = join(dir, "icons");
  const appIconSet = join(dir, "AppIcon.appiconset");
  mkdirSync(icons);
  mkdirSync(appIconSet);
  writeFileSync(join(icons, "AppIcon-512@2x.png"), "avatar");
  writeFileSync(join(appIconSet, "AppIcon-512@2x.png"), "tauri placeholder");
  writeFileSync(join(appIconSet, "Contents.json"), "{}");
  assert.equal(syncIosAppIcons({ icons, appIconSet }), 1);
  assert.equal(readFileSync(join(appIconSet, "AppIcon-512@2x.png"), "utf8"), "avatar");
  assert.deepEqual(readdirSync(appIconSet).sort(), ["AppIcon-512@2x.png", "Contents.json"]);
  assert.throws(() => syncIosAppIcons({ icons, appIconSet: join(dir, "missing") }), /no AppIcon set/u);
});

test("the committed iOS icons are the desktop app's", () => {
  const root = new URL("../../apps/", import.meta.url);
  for (const file of readdirSync(new URL("desktop/src-tauri/icons/ios/", root))) {
    assert.ok(readFileSync(new URL(`desktop/src-tauri/icons/ios/${file}`, root))
      .equals(readFileSync(new URL(`mobile/src-tauri/icons/ios/${file}`, root))), file);
  }
});
