// The generated (gitignored) Xcode project compiles its own copy of the call panel.
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

export function syncIosCallActivity({
  source = resolve(root, "apps/mobile/ios/call-activity"),
  icon = resolve(root, "apps/mobile/src-tauri/icons/ios/AppIcon-60x60@3x.png"),
  apple = resolve(root, "apps/mobile/src-tauri/gen/apple"),
} = {}) {
  if (!existsSync(apple)) throw new Error(`The generated iOS project was not found: ${apple}`);
  const target = resolve(apple, "CallActivity");
  cpSync(source, target, { recursive: true });
  const image = resolve(target, "Widget/Assets.xcassets/AvatarIcon.imageset");
  mkdirSync(image, { recursive: true });
  cpSync(icon, resolve(image, "icon.png"));
  const info = { author: "xcode", version: 1 };
  writeFileSync(resolve(target, "Widget/Assets.xcassets/Contents.json"), JSON.stringify({ info }));
  writeFileSync(resolve(image, "Contents.json"), JSON.stringify({ images: [{ filename: "icon.png", idiom: "universal" }], info }));
  return target;
}
