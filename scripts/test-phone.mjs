#!/usr/bin/env node
/**
 * The phone as a client of the computers that host Hermes and models: builds the
 * Rust history store bridge, then runs every test that needs it. Unlike a plain
 * `pnpm test`, a missing bridge fails here instead of skipping.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
function run(command, args) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32",
      env: { ...process.env, ASSISTANT_REQUIRE_REPLICA_HARNESS: "1" } });
    child.once("error", () => resolve(1));
    child.once("exit", code => resolve(code ?? 1));
  });
}

const built = await run("cargo", ["build", "--manifest-path", "crates/conversation-store/Cargo.toml", "--example", "replica_harness", "--features", "replica-harness"]);
if (built !== 0) {
  console.error("The history store bridge did not build. It needs Rust 1.92 or newer (`rustup update stable`).");
  process.exit(built);
}
const packages = await run("pnpm", ["build:packages"]);
if (packages !== 0) process.exit(packages);
const results = await Promise.all([
  run("pnpm", ["--filter", "@assistant/mobile", "exec", "vitest", "run", "tests/phone-and-computers.test.ts", "tests/agent-thread-prompt.test.ts"]),
  run("pnpm", ["--filter", "@assistant/desktop", "exec", "vitest", "run", "tests/conversation-host-service.test.ts"]),
]);
process.exit(results.find(code => code !== 0) ?? 0);
