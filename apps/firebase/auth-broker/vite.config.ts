import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export default defineConfig({
  envDir: root,
  resolve: {
    alias: [
      {
        find: /^@assistant\/core\/auth$/,
        replacement: resolve(root, "packages/core/src/auth.ts"),
      },
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 5100,
    strictPort: true,
  },
});
