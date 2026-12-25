import { dirname, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const assistantRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const coreBrowserEntry = resolve(assistantRoot, "packages/core/src/browser.ts");
const coreConversationEntry = resolve(assistantRoot, "packages/core/src/conversation.ts");
const uiEntry = resolve(assistantRoot, "packages/ui/src/index.ts");
const workspaceOpenRtcEntry = resolve(assistantRoot, "../openrtc/packages/openrtc/dist/index.js");
const workspaceOpenRtcNativeEntry = resolve(assistantRoot, "../openrtc/packages/openrtc/dist/native.js");
const useWorkspaceOpenRtcContract = process.env.ASSISTANT_OPENRTC_WORKSPACE_CONTRACT === "1";
const tauriDevHost = process.env.TAURI_DEV_HOST;

const dependencyStore = resolve(assistantRoot, "node_modules/.pnpm");
const devFileRoots = [
  assistantRoot,
  realpathSync(resolve(assistantRoot, "node_modules")),
  ...(existsSync(dependencyStore) ? [realpathSync(dependencyStore)] : []),
];

// Node 25 defines its own `localStorage` global, which has no methods without a
// storage file and hides the test DOM's. Node 20 rejects the flag, so probe first.
const testExecArgv = process.allowedNodeEnvironmentFlags.has("--experimental-webstorage")
  ? ["--no-experimental-webstorage"]
  : [];

// Every worker loads the whole app. One per CPU takes 5 GB or more on a large PC and starves other work.
const testWorkers = Math.min(8, Math.max(1, availableParallelism() - 1));

export default defineConfig({
  envDir: assistantRoot,
  clearScreen: false,
  test: { execArgv: testExecArgv, maxWorkers: testWorkers },
  plugins: [react(), tailwindcss()],
  server: {
    host: tauriDevHost ?? "127.0.0.1",
    port: 1422,
    strictPort: true,
    fs: { allow: devFileRoots },
    hmr: tauriDevHost ? { protocol: "ws", host: tauriDevHost, port: 1423 } : undefined,
    watch: { ignored: ["**/src-tauri/target/**"] }
  },
  resolve: {
    dedupe: ["react", "react-dom", "framer-motion"],
    conditions: [
      "onnxruntime-web-use-extern-wasm",
      "module",
      "browser",
      "development|production",
    ],
    alias: [
      { find: /^@assistant\/core\/browser$/, replacement: coreBrowserEntry },
      { find: /^@assistant\/core\/conversation$/, replacement: coreConversationEntry },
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
    include: ["@assistant/core > openrtc > tweetnacl"],
  },
  worker: {
    format: "es",
  },
});
