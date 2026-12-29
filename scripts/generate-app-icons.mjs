#!/usr/bin/env node
import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const icons = resolve(root, 'apps/desktop/src-tauri/icons');
// The flattened vector has no filters; its opaque background fills the app icon canvas.
execFileSync(process.execPath, [resolve(root, 'apps/desktop/node_modules/@tauri-apps/cli/tauri.js'),
  'icon', resolve(icons, 'source.svg'), '--output', icons, '--ios-color', '#111315'], { stdio: 'inherit' });
const trayOutput = resolve(root, '.artifacts/icon-generation/tray');
execFileSync(process.execPath, [resolve(root, 'apps/desktop/node_modules/@tauri-apps/cli/tauri.js'),
  'icon', resolve(icons, 'tray.svg'), '--output', trayOutput, '--png', '64'], { stdio: 'inherit' });
copyFileSync(resolve(trayOutput, '64x64.png'), resolve(icons, 'tray.png'));
// `tauri icon` writes RGBA. App Store Connect rejects a 1024px icon with an alpha channel, so save
// ios/AppIcon-512@2x.png as RGB after regenerating; scripts/tests/ios-privacy-manifest.test.mjs checks it.
const mobile = resolve(root, 'apps/mobile/src-tauri/icons');
mkdirSync(mobile, { recursive: true });
copyFileSync(resolve(icons, 'icon.png'), resolve(mobile, 'icon.png'));
for (const platform of ['ios', 'android']) cpSync(resolve(icons, platform), resolve(mobile, platform), { recursive: true });
const apple = resolve(root, 'apps/mobile/src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset');
if (existsSync(apple)) for (const file of readdirSync(resolve(icons, 'ios'))) copyFileSync(resolve(icons, 'ios', file), resolve(apple, file));
const android = resolve(root, 'apps/mobile/src-tauri/gen/android/app/src/main/res');
if (existsSync(android)) cpSync(resolve(icons, 'android'), android, { recursive: true });
for (const app of ['desktop', 'mobile', 'avatar-web']) {
  const publicDir = resolve(root, 'apps', app, 'public');
  mkdirSync(publicDir, { recursive: true });
  copyFileSync(resolve(icons, 'source.svg'), resolve(publicDir, 'favicon.svg'));
  copyFileSync(resolve(icons, 'icon.ico'), resolve(publicDir, 'favicon.ico'));
  copyFileSync(resolve(icons, 'ios/AppIcon-60x60@3x.png'), resolve(publicDir, 'apple-touch-icon.png'));
}
