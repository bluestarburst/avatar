import assert from "node:assert/strict";
import test from "node:test";
import { desktopDebugPlan } from "../lib/desktop-debug-plan.mjs";

test("macOS builds and reopens a debug app isolated from the release identity", () => {
  const { build, bundleName } = desktopDebugPlan("darwin", []);
  assert.equal(bundleName, "Avatar Dev.app");
  assert.deepEqual(build.slice(0, -1), [
    "--filter", "@assistant/desktop", "exec", "tauri", "build",
    "--debug", "--bundles", "app", "--config",
  ]);
  assert.deepEqual(JSON.parse(build.at(-1)), {
    productName: "Avatar Dev",
    identifier: "app.openrtc.avatar.desktop.dev",
    bundle: { createUpdaterArtifacts: false, externalBin: ["binaries/uv", "binaries/rg"] },
  });
  assert.deepEqual(desktopDebugPlan("darwin", ["--bundle"]), { bundleName, build: null });
});

test("live reload forwards Tauri flags and keeps other platforms on dev", () => {
  for (const platform of ["win32", "linux", "darwin"]) {
    const flags = ["--no-watch"];
    for (const args of [flags, ["--live", ...flags]]) {
      const { bundleName, devArgs } = desktopDebugPlan(platform, args);
      assert.equal(bundleName, null);
      assert.equal(devArgs[0], "--config");
      const config = JSON.parse(devArgs[1]);
      assert.equal(config.identifier, "app.openrtc.avatar.desktop.dev");
      assert.deepEqual(config.bundle.externalBin, ["binaries/uv", "binaries/rg"]);
      assert.deepEqual(devArgs.slice(2), flags);
    }
  }
  assert.equal(desktopDebugPlan("win32", []).devArgs.length, 2);
});
