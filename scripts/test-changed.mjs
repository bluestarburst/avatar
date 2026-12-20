#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createChangedTestPlan } from "./lib/changed-test-plan.mjs";
import { runBoundedChecks } from "./lib/parallel-checks.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";
const planOnly = process.argv.includes("--plan");
const explicitPaths = process.argv
  .find((argument) => argument.startsWith("--paths="))
  ?.slice("--paths=".length)
  .split(",")
  .filter(Boolean);
const plan = createChangedTestPlan(explicitPaths ?? changedPaths());

console.log(`[test-changed] paths=${plan.paths.length} lanes=${plan.lanes.join(",") || "none"}`);
if (plan.nativeScenarios.length > 0) {
  console.log(
    `[test-changed] native acceptance recommended after deterministic gates: ${plan.nativeScenarios.join(",")}`,
  );
}
if (planOnly || plan.lanes.length === 0) {
  for (const reason of plan.nativeReasons) {
    console.log(`[test-changed] escalation: ${reason}`);
  }
  process.exit(0);
}

const checks = plan.lanes.map((lane) => laneCheck(lane));
await runBoundedChecks({
  checks,
  cwd: assistantRoot,
  prefix: "test-changed",
  concurrency: Number(process.env.ASSISTANT_TEST_JOBS ?? 2),
});

function changedPaths() {
  const paths = new Set();
  for (const args of [
    ["diff", "--name-only", "--relative", "HEAD"],
    ["diff", "--cached", "--name-only", "--relative", "HEAD"],
    ["ls-files", "--others", "--exclude-standard"],
  ]) {
    const result = spawnSync("git", args, {
      cwd: assistantRoot,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    }
    for (const path of result.stdout.split(/\r?\n/u)) {
      if (path.trim()) paths.add(path.trim());
    }
  }
  return [...paths];
}

function laneCheck(lane) {
  const checks = {
    "connection-fast": {
      label: "connection deterministic lane",
      command: pnpm,
      args: ["test:connection:fast"],
    },
    "conversation-fast": {
      label: "conversation deterministic lane",
      command: pnpm,
      args: ["test:conversation:fast"],
    },
    "speech-fast": {
      label: "speech deterministic lane",
      command: pnpm,
      args: ["test:speech:fast"],
    },
    "conversation-sqlite": {
      label: "conversation SQLite lane",
      command: pnpm,
      args: ["test:conversation:sqlite"],
    },
    core: {
      label: "core package tests",
      command: pnpm,
      args: ["--dir", "packages/core", "exec", "vitest", "run", "--reporter=dot"],
    },
    ui: {
      label: "shared UI package tests",
      command: pnpm,
      args: ["--dir", "packages/ui", "exec", "vitest", "run", "--reporter=dot"],
    },
    desktop: {
      label: "desktop package tests",
      command: pnpm,
      args: ["--dir", "apps/desktop", "exec", "vitest", "run", "--reporter=dot"],
    },
    mobile: {
      label: "mobile package tests",
      command: pnpm,
      args: ["--dir", "apps/mobile", "exec", "vitest", "run", "--reporter=dot"],
    },
    "desktop-rust": {
      label: "desktop Rust library tests",
      command: cargo,
      args: ["test", "--manifest-path", "apps/desktop/src-tauri/Cargo.toml", "--lib"],
    },
    "mobile-rust": {
      label: "mobile Rust library tests",
      command: cargo,
      args: ["test", "--manifest-path", "apps/mobile/src-tauri/Cargo.toml", "--lib"],
    },
    tooling: {
      label: "test-tooling contracts",
      command: pnpm,
      args: ["test:tooling"],
    },
  };
  return checks[lane];
}
