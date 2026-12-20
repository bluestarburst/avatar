// `tauri ios init` writes Tauri's placeholder AppIcon set into the generated (gitignored) Xcode project.
// Every iOS build copies the committed Avatar icons over it, so the phone shows the desktop app's icon.
import { copyFileSync, existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

export function syncIosAppIcons({
  icons = resolve(root, "apps/mobile/src-tauri/icons/ios"),
  appIconSet = resolve(root, "apps/mobile/src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset"),
} = {}) {
  if (!existsSync(appIconSet)) throw new Error(`The generated iOS project has no AppIcon set: ${appIconSet}`);
  const files = readdirSync(icons).filter((file) => file.endsWith(".png"));
  for (const file of files) copyFileSync(resolve(icons, file), resolve(appIconSet, file));
  return files.length;
}
