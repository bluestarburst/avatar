import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const assistantRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const buildRs = join(assistantRoot, "apps", "desktop", "src-tauri", "build.rs");
const setupRs = join(assistantRoot, "apps", "desktop", "src-tauri", "src", "assistant_setup.rs");
const agents = join(assistantRoot, "AGENTS.md");

test("desktop release builds bake managed setup and hard-fail when it is off", async () => {
  const [build, setup, guide] = await Promise.all([
    readFile(buildRs, "utf8"),
    readFile(setupRs, "utf8"),
    readFile(agents, "utf8"),
  ]);

  assert.match(build, /emit_managed_setup_build_setting\s*\(\)/u);
  assert.match(build, /cargo:rerun-if-env-changed=VITE_ASSISTANT_MANAGED_SETUP_VERSION/u);
  assert.match(build, /cargo:rustc-env=VITE_ASSISTANT_MANAGED_SETUP_VERSION=/u);
  assert.match(build, /Release desktop builds require managed setup/u);
  assert.match(build, /emit_native_harness_build_setting\s*\(\)/u);
  assert.match(build, /verify_release_fabric_sidecar\s*\(\)/u);

  assert.match(
    setup,
    /option_env!\("VITE_ASSISTANT_MANAGED_SETUP_VERSION"\)\s*!=\s*Some\("1"\)/u,
  );
  assert.match(guide, /Desktop rebuild \/ install — mandatory/u);
  assert.match(guide, /VITE_ASSISTANT_MANAGED_SETUP_VERSION/u);
  assert.match(guide, /hard-fails/u);
  assert.match(guide, /assistant-companion/u);
  assert.match(guide, /setup-policy\.log/u);

  const rule = await readFile(
    join(assistantRoot, ".cursor", "rules", "desktop-release-installs.mdc"),
    "utf8",
  );
  assert.match(rule, /alwaysApply:\s*true/u);
  assert.match(rule, /Desktop release installs — mandatory/u);
  assert.match(rule, /assistant-companion/u);
  assert.match(rule, /desktop:install:macos/u);
  assert.match(rule, /Avatar Dev\.app/u);
  assert.match(guide, /desktop:install:macos/u);
  assert.match(guide, /Never do these/u);
  assert.match(guide, /Contents\/MacOS/u);
});
