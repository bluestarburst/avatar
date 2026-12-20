#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundedChecks } from "./lib/parallel-checks.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

await runBoundedChecks({
  cwd: assistantRoot,
  prefix: "conversation-fast",
  concurrency: Number(process.env.ASSISTANT_TEST_JOBS ?? 2),
  checks: [
    {
      label: "core protocol, repository, and client regressions",
      command: pnpm,
      args: [
        "--dir",
        "packages/core",
        "exec",
        "vitest",
        "run",
        "--reporter=dot",
        "tests/conversation-protocol.test.ts",
        "tests/conversation-workspace-protocol.test.ts",
        "tests/conversation-workspace-repository.test.ts",
        "tests/conversation-workspace-client.test.ts",
      ],
    },
    {
      label: "desktop host and two-client regressions",
      command: pnpm,
      args: [
        "--dir",
        "apps/desktop",
        "exec",
        "vitest",
        "run",
        "--reporter=dot",
        "tests/conversation-workspace-host-protocol.test.ts",
        "tests/conversation-workspace-two-client.test.ts",
        "tests/companion-worker.test.ts",
      ],
    },
    {
      label: "mobile outbox and projection regressions",
      command: pnpm,
      args: [
        "--dir",
        "apps/mobile",
        "exec",
        "vitest",
        "run",
        "--reporter=dot",
        "tests/mobile-conversation-store.test.ts",
      ],
    },
  ],
});
