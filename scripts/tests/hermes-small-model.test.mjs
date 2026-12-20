import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHermesSmallModel, resolveManagedHermesBinary } from "../lib/hermes-small-model.mjs";

test("small-model selection honors a CLI value after pnpm's separator", () => {
  assert.equal(
    resolveHermesSmallModel(["--", "--model", "qwen3.5:0.8b"], { HERMES_SMALL_MODEL: "qwen3.5:2b" }),
    "qwen3.5:0.8b",
  );
});

test("small-model selection falls back to an environment value and rejects shell syntax", () => {
  assert.equal(resolveHermesSmallModel([], { HERMES_SMALL_MODEL: "qwen3.5:0.8b" }), "qwen3.5:0.8b");
  assert.equal(resolveHermesSmallModel([], {}), "qwen3.5:0.8b");
  assert.throws(() => resolveHermesSmallModel(["--model", "$(bad)"], {}), /unsupported characters/);
});

test("small-model evidence selects the active managed release instead of the stale bootstrap tool", () => {
  const appData = mkdtempSync(join(tmpdir(), "assistant-hermes-e2e-"));
  try {
    const home = join(appData, "hermes", "home");
    const installId = "b9691d74-3427-44a7-88c0-ae54ebccc904";
    const binary = join(appData, "hermes", "releases", installId,
      "hermes-agent-2026.9.24", "venv", "bin", "hermes");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(appData, "hermes", "bin"), { recursive: true });
    mkdirSync(join(binary, ".."), { recursive: true });
    writeFileSync(join(appData, "hermes", "bin", "hermes"), "old bootstrap executable");
    writeFileSync(binary, "active executable");
    writeFileSync(join(home, "managed-release.json"), JSON.stringify({
      version: "0.21.5", tag: "v2026.9.24", install_id: installId,
    }));
    assert.deepEqual(resolveManagedHermesBinary(appData, "darwin"), { binary, version: "0.21.5" });
    writeFileSync(join(home, "managed-release.json"), JSON.stringify({
      version: "0.21.5", tag: "v2026.9.24", install_id: "../old",
    }));
    assert.throws(() => resolveManagedHermesBinary(appData, "darwin"), /invalid install ID/);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});
