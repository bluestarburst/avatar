import assert from "node:assert/strict";
import test from "node:test";
import { createChangedTestPlan } from "../lib/changed-test-plan.mjs";

test("routes presentation-only changes to package tests without native E2E", () => {
  const plan = createChangedTestPlan(["packages/ui/src/components.tsx"]);
  assert.deepEqual(plan.lanes, ["ui"]);
  assert.deepEqual(plan.nativeScenarios, []);
});

test("routes protocol and persistence changes to deterministic ownership lanes", () => {
  const plan = createChangedTestPlan([
    "packages/core/src/conversation/workspaceProtocol.ts",
    "crates/conversation-store/src/lib.rs",
  ]);
  assert.deepEqual(plan.lanes, [
    "conversation-fast",
    "conversation-sqlite",
  ]);
  assert.deepEqual(plan.nativeScenarios, []);
});

test("routes local speech changes to one deterministic lane before native smoke", () => {
  const plan = createChangedTestPlan([
    "packages/core/src/speech/localTts.ts",
    "apps/desktop/src/localSpeechEngine.ts",
    "apps/mobile/tests/local-speech-engine.test.ts",
    "crates/local-speech/src/lib.rs",
    "crates/tauri-plugin-local-audio/src/lib.rs",
  ]);
  assert.deepEqual(plan.lanes, ["speech-fast"]);
  assert.deepEqual(plan.nativeScenarios, ["speech"]);
  assert.equal(plan.lanes.some((lane) => lane.includes("e2e")), false);
});

test("recommends but never automatically schedules native acceptance", () => {
  const plan = createChangedTestPlan([
    "apps/mobile/src-tauri/src/pairing_store.rs",
    "packages/core/src/browser.ts",
  ]);
  assert.deepEqual(plan.lanes, [
    "connection-fast",
    "core",
    "mobile-rust",
  ]);
  assert.deepEqual(plan.nativeScenarios, ["connection"]);
  assert.equal(plan.lanes.some((lane) => lane.includes("e2e")), false);
});

test("keeps documentation and unknown paths on a static audit lane", () => {
  assert.deepEqual(
    createChangedTestPlan(["docs/testing-strategy.md"]).lanes,
    ["tooling"],
  );
  assert.deepEqual(
    createChangedTestPlan(["new-area/contract.txt"]).lanes,
    ["tooling"],
  );
});
