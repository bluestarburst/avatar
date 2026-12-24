#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findHermesPython,
  listHermesContracts,
  locateHermesSource,
  unittestVerdict,
} from "./lib/hermes-contracts.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const testsDirectory = join(assistantRoot, "apps/desktop/tests");

function fail(message) {
  console.error(`[hermes-contracts] ${message}`);
  process.exit(1);
}

let source;
try {
  source = locateHermesSource(assistantRoot);
} catch (error) {
  fail(error.message);
}
const python = findHermesPython(source);
if (!python) fail(`No venv or .venv Python in ${source}`);
const contracts = listHermesContracts(testsDirectory);
if (!contracts.length) fail(`No Hermes contract tests found in ${testsDirectory}`);

console.log(`[hermes-contracts] source: ${source}`);
const failed = [];
for (const name of contracts) {
  // Tests make their own homes. This one keeps anything they miss, including
  // import-time writes, out of the user's real Hermes home.
  const home = mkdtempSync(join(tmpdir(), "assistant-hermes-contracts-"));
  const result = spawnSync(python, [join(testsDirectory, name), "-v"], {
    cwd: assistantRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      ASSISTANT_TEST_HERMES_SOURCE: source,
      ASSISTANT_HERMES_ROOT: home,
      HERMES_HOME: home,
      // Leave the installed release and the worktree without bytecode caches.
      PYTHONDONTWRITEBYTECODE: "1",
    },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    console.warn(`[hermes-contracts] could not remove ${home}`);
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const verdict = result.error
    ? { passed: false, detail: result.error.message }
    : unittestVerdict(result.status, output);
  if (!verdict.passed) {
    failed.push(`${name}: ${verdict.detail}`);
    console.log(output);
  }
  console.log(`[hermes-contracts] ${verdict.passed ? "pass" : "FAIL"} ${name}: ${verdict.detail}`);
}

if (failed.length) {
  fail(`${failed.length} of ${contracts.length} contract files failed:\n  ${failed.join("\n  ")}`);
}
console.log(`[hermes-contracts] all ${contracts.length} contract files passed with no skips`);
