import { dirname, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import wasm from "vite-plugin-wasm";

// One site: the landing at / and the browser controller (the phone app, built
// from apps/mobile source) at /app/. OpenRTC's WASM needs three
// things: vite-plugin-wasm, exclude openrtc from optimizeDeps, and
// stub native/Tauri entries so the web graph cannot construct them.
const here = dirname(fileURLToPath(import.meta.url));
const assistantRoot = resolve(here, "../..");
const dependencyStore = resolve(assistantRoot, "node_modules/.pnpm");
const devFileRoots = [
  assistantRoot,
  realpathSync(resolve(assistantRoot, "node_modules")),
  ...(existsSync(dependencyStore) ? [realpathSync(dependencyStore)] : []),
];

export default defineConfig({
  envDir: assistantRoot,
  // Parallel cache so desktop/mobile Vite prebundles do not collide with web.
  cacheDir: resolve(assistantRoot, "node_modules/.vite-avatar-web"),
  define: {
    // Hosted /app/ is always the browser/WASM runtime — never auto→native.
    "import.meta.env.VITE_OPENRTC_RUNTIME": JSON.stringify("browser"),
  },
  plugins: [react(), tailwindcss(), wasm()],
  assetsInclude: ["**/*.wasm"],
  server: { host: "127.0.0.1", port: 4590, strictPort: true, fs: { allow: devFileRoots } },
  resolve: {
    dedupe: ["react", "react-dom", "framer-motion", "openrtc"],
    conditions: ["onnxruntime-web-use-extern-wasm", "module", "browser", "development|production"],
    alias: [
      { find: /^@assistant\/core\/browser$/, replacement: resolve(assistantRoot, "packages/core/src/browser.ts") },
      { find: /^@assistant\/core\/conversation$/, replacement: resolve(assistantRoot, "packages/core/src/conversation.ts") },
      { find: /^@assistant\/ui$/, replacement: resolve(assistantRoot, "packages/ui/src/index.ts") },
      // Web-only stubs: native OpenRTC + Tauri bridge must not run in /app/.
      { find: /^openrtc\/native$/, replacement: resolve(here, "src/client/openrtc-native-stub.ts") },
      { find: /^openrtc-tauri\/ipc$/, replacement: resolve(here, "src/client/openrtc-tauri-stub.ts") },
      { find: /^openrtc-tauri$/, replacement: resolve(here, "src/client/openrtc-tauri-stub.ts") },
    ],
  },
  optimizeDeps: { exclude: ["openrtc"], include: ["openrtc > tweetnacl"] },
  worker: { format: "es" },
  build: {
    sourcemap: false,
    rollupOptions: {
      input: {
        landing: resolve(here, "index.html"),
        app: resolve(here, "app/index.html"),
        privacy: resolve(here, "privacy/index.html"),
        terms: resolve(here, "terms/index.html"),
        support: resolve(here, "support/index.html"),
      },
    },
  },
});
