import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const allowedWriters = new Set([
  "apps/desktop/src-tauri/src/hermes_backend.rs",
  // Version-qualified native profile/config APIs, plus bounded rollback of
  // their idle configuration transaction. Memory seeding uses Hermes' API.
  "apps/desktop/src-tauri/src/hermes_companion.py",
  "apps/desktop/src-tauri/src/hermes_models.py",
]);

function sidecarRgPath() {
  const triples = {
    "darwin:arm64": "aarch64-apple-darwin",
    "darwin:x64": "x86_64-apple-darwin",
    "win32:x64": "x86_64-pc-windows-msvc",
    "linux:x64": "x86_64-unknown-linux-gnu",
  };
  const triple = triples[`${process.platform}:${process.arch}`];
  if (!triple) return null;
  const candidate = resolve(
    root,
    "apps/desktop/src-tauri/binaries",
    `rg-${triple}${process.platform === "win32" ? ".exe" : ""}`,
  );
  return existsSync(candidate) ? candidate : null;
}

function listSourceFiles() {
  const rgCandidates = ["rg", sidecarRgPath()].filter(Boolean);
  for (const rgBinary of rgCandidates) {
    try {
      return execFileSync(rgBinary, ["--files", "apps", "packages", "crates"], {
        cwd: root,
        encoding: "utf8",
      })
        .split(/\r?\n/)
        .map((file) => file.trim().replaceAll("\\", "/"))
        .filter(Boolean);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "apps", "packages", "crates"],
    { cwd: root, encoding: "utf8" },
  )
    .split(/\r?\n/)
    .map((file) => file.trim().replaceAll("\\", "/"))
    .filter(Boolean);
}

test("Hermes-owned state has no Assistant writer outside the provider adapter and native setup boundary", async () => {
  const files = listSourceFiles()
    .filter((file) => /\.(?:rs|ts|tsx|js|mjs|py)$/.test(file) && !file.includes("/tests/") && !file.includes("/target/") && !file.endsWith("_test.rs"));
  const violations = [];
  const protectedState = /(?:jobs\.json|MEMORY\.md|USER\.md|memory_store\.db|config\.yaml)/;
  const writeOperation = /(?:writeFile|write_text|fs::write|File::create|OpenOptions|INSERT\s+INTO|UPDATE\s+.+SET)/i;
  for (const file of files) {
    let source = await readFile(resolve(root, file), "utf8");
    if (file.endsWith(".rs")) {
      // Inline fixtures are not production writers. Checking for an existing
      // profile before invoking its native helper is also a read-only path.
      source = source.split("#[cfg(test)]")[0]
        .replace(/\.join\("config\.yaml"\)\.is_file\(\)/gu, "");
    }
    // Pocket model YAML belongs to the speech runtime, not a Hermes profile.
    // Other config.yaml references still participate in the ownership check.
    source = source
      .replace(/model_dir\s*\/\s*"config\.yaml(?:\.tmp)?"/gu, "")
      .replace(/ROOT\s*\/\s*"model\/config\.yaml"/gu, "");
    if (protectedState.test(source) && writeOperation.test(source) && !allowedWriters.has(file)) violations.push(file);
  }
  assert.deepEqual(violations, [], `Unexpected direct Hermes state writers: ${violations.join(", ")}`);
});
