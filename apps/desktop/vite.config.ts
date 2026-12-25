import { dirname, resolve } from "node:path";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const assistantRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const coreBrowserEntry = resolve(assistantRoot, "packages/core/src/browser.ts");
const coreConversationEntry = resolve(assistantRoot, "packages/core/src/conversation.ts");
const coreEntry = resolve(assistantRoot, "packages/core/src/public.ts");
const adaptersEntry = resolve(assistantRoot, "packages/adapters/src/index.ts");
const adaptersBrowserEntry = resolve(assistantRoot, "packages/adapters/src/browser.ts");
const agentEntry = resolve(assistantRoot, "packages/agent/src/index.ts");
const uiEntry = resolve(assistantRoot, "packages/ui/src/index.ts");
const corePresentationEntry = resolve(assistantRoot, "packages/core/src/presentation.ts");
// Node 25 defines its own `localStorage` global, which has no methods without a
// storage file and hides the test DOM's. Node 20 rejects the flag, so probe first.
const testExecArgv = process.allowedNodeEnvironmentFlags.has("--experimental-webstorage")
  ? ["--no-experimental-webstorage"]
  : [];
const appRoot = dirname(fileURLToPath(import.meta.url));
const workspaceOpenRtcEntry = resolve(assistantRoot, "../openrtc/packages/openrtc/dist/index.js");
const workspaceOpenRtcNativeEntry = resolve(assistantRoot, "../openrtc/packages/openrtc/dist/native.js");
const useWorkspaceOpenRtcContract = process.env.ASSISTANT_OPENRTC_WORKSPACE_CONTRACT === "1";
const tauriDevHost = process.env.TAURI_DEV_HOST;

// Every worker loads the whole app. One per CPU takes 5 GB or more on a large PC and starves other work.
const testWorkers = Math.min(8, Math.max(1, availableParallelism() - 1));

export default defineConfig({
  envDir: assistantRoot,
  clearScreen: false,
  plugins: [react(), tailwindcss()],
  server: {
    host: tauriDevHost ?? "127.0.0.1",
    port: 1420,
    strictPort: true,
    hmr: tauriDevHost ? { protocol: "ws", host: tauriDevHost, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/target/**"] }
  },
  resolve: {
    dedupe: ["react", "react-dom", "framer-motion", "three", "@pixiv/three-vrm", "@pixiv/three-vrm-animation"],
    conditions: [
      "onnxruntime-web-use-extern-wasm",
      "module",
      "browser",
      "development|production",
    ],
    alias: [
      { find: /^@assistant\/core\/browser$/, replacement: coreBrowserEntry },
      { find: /^@assistant\/core\/conversation$/, replacement: coreConversationEntry },
      { find: /^@assistant\/core\/presentation$/, replacement: corePresentationEntry },
      { find: /^@assistant\/core$/, replacement: coreEntry },
      { find: /^@assistant\/adapters\/browser$/, replacement: adaptersBrowserEntry },
      { find: /^@assistant\/adapters$/, replacement: adaptersEntry },
      { find: /^@assistant\/agent$/, replacement: agentEntry },
      { find: /^@assistant\/ui$/, replacement: uiEntry },
      ...(useWorkspaceOpenRtcContract
        ? [
          { find: /^openrtc$/, replacement: workspaceOpenRtcEntry },
          { find: /^openrtc\/native$/, replacement: workspaceOpenRtcNativeEntry },
        ]
        : []),
    ],
  },
  optimizeDeps: {
    exclude: ["openrtc"],
  },
  worker: {
    format: "es",
  },
  build: {
    // The main window and the Avatar mode overlay window share one bundle.
    rollupOptions: { input: { main: resolve(appRoot, "index.html"), avatar: resolve(appRoot, "avatar.html") } },
  },
  // Importing the whole app takes longer than Vitest's 5 seconds on a busy machine.
  test: { execArgv: testExecArgv, maxWorkers: testWorkers, testTimeout: 20_000 },
});
