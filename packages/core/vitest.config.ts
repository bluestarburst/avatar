import { defineConfig } from "vitest/config";

export default defineConfig({
  ssr: {
    noExternal: ["openrtc-tauri"],
  },
  server: {
    deps: {
      inline: ["openrtc-tauri"],
    },
  },
});
