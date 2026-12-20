// Only the official release bundles Fabric. Keep contributor data isolated.
const devConfig = {
  productName: "Avatar Dev",
  identifier: "app.openrtc.avatar.desktop.dev",
  bundle: { createUpdaterArtifacts: false, externalBin: ["binaries/uv", "binaries/rg"] },
};

export function desktopDebugPlan(platform, args) {
  const config = ["--config", JSON.stringify(devConfig)];
  if (platform !== "darwin" || (args.length && args[0] !== "--bundle")) {
    const flags = args[0] === "--live" ? args.slice(1) : args;
    return { bundleName: null, devArgs: [...config, ...flags] };
  }
  return {
    bundleName: "Avatar Dev.app",
    build: args[0] === "--bundle" ? null : [
      "--filter", "@assistant/desktop", "exec", "tauri", "build",
      "--debug", "--bundles", "app", ...config,
    ],
  };
}
