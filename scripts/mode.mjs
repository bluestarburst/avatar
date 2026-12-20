#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const WORKSPACE_ROOT = path.resolve(ROOT, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const corePkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'packages/core/package.json'), 'utf8'));
const hasWorkspaceRoot = fs.existsSync(path.join(WORKSPACE_ROOT, '.gitmodules'));

console.log(`mode: ${hasWorkspaceRoot ? 'workspace child' : 'standalone assistant workspace'}`);
console.log(`package manager: ${pkg.packageManager ?? 'unspecified'}`);
console.log(`core OpenRTC dependency: openrtc=${corePkg.dependencies?.openrtc ?? 'missing'} (published package)`);
console.log(`native bridge: openrtc-tauri=${corePkg.dependencies?.['openrtc-tauri'] ?? 'missing'} and openrtc-tauri-plugin=1.0.3 from published registries`);
console.log('browser/core tests: local in-memory transport works without hosted credentials');
console.log('\ncommands:');
console.log('- check: `pnpm check`');
console.log('- test: `pnpm test`');
console.log('- desktop/mobile dev: `pnpm dev:desktop`, `pnpm dev:mobile`');
console.log('- OpenRTC source co-dev: `pnpm test:workspace:openrtc-native-contracts` from the full workspace');
