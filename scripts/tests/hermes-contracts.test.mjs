import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unittestVerdict } from "../lib/hermes-contracts.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const summary = (ran, line) => `\n${"-".repeat(70)}\nRan ${ran} tests in 0.123s\n\n${line}\n`;

test("a contract file passes only when every test ran and passed", () => {
  assert.equal(unittestVerdict(0, summary(3, "OK")).passed, true);
  // unittest exits 0 here, which is the false pass the runner exists to stop.
  assert.equal(unittestVerdict(0, summary(3, "OK (skipped=3)").replaceAll("\n", "\r\n")).passed, false);
  assert.equal(unittestVerdict(0, summary(3, "OK (skipped=1, expected failures=1)")).passed, false);
  assert.equal(unittestVerdict(0, summary(0, "OK")).passed, false);
  assert.equal(unittestVerdict(1, summary(3, "FAILED (failures=1)")).passed, false);
  assert.equal(unittestVerdict(0, "").passed, false);
  // A child run quoted in the output must not override the file's own summary.
  assert.equal(unittestVerdict(0, summary(1, "OK") + summary(3, "OK (skipped=2)")).passed, false);
});

test("the contract runner fails when the Hermes source is missing", () => {
  const result = spawnSync(process.execPath, [join(assistantRoot, "scripts/run-hermes-contracts.mjs")], {
    encoding: "utf8",
    env: { ...process.env, ASSISTANT_TEST_HERMES_SOURCE: join(assistantRoot, "missing-hermes-source") },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ASSISTANT_TEST_HERMES_SOURCE is not a directory/u);
});
