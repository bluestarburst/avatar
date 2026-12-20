#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundedChecks } from "./lib/parallel-checks.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

await runBoundedChecks({
  checks: [
    {
      label: "OpenRTC avenue and bilateral connection contracts",
      command: pnpm,
      args: [
        "--dir", "packages/core", "exec", "vitest", "run", "--reporter=dot",
        "tests/browser-presence.test.ts",
        "tests/conversation-device-enrollment.test.ts",
        "tests/conversation-protocol.test.ts",
      ],
    },
    {
      label: "desktop device enrollment regressions",
      command: pnpm,
      args: [
        "--dir", "apps/desktop", "exec", "vitest", "run", "--reporter=dot",
        "tests/device-enrollment-host.test.ts",
        "tests/pairing-panel.test.tsx",
        "tests/meshHost.test.ts",
      ],
    },
    {
      label: "mobile auto-connect regressions",
      command: pnpm,
      args: [
        "--dir", "apps/mobile", "exec", "vitest", "run", "--reporter=dot",
        "tests/device-enrollment-client.test.ts",
        "tests/mobile.test.ts",
      ],
    },
    {
      label: "connection harness contracts",
      command: process.execPath,
      args: [
        "--test",
        "scripts/tests/native-connection-evidence.test.mjs",
        "scripts/tests/native-e2e-scenarios.test.mjs",
        "scripts/tests/desktop-host-process-guard.test.mjs",
        "scripts/tests/dev-loop-contract.test.mjs",
        "scripts/tests/desktop-release-build-gates.test.mjs",
      ],
    },
  ],
  cwd: assistantRoot,
  prefix: "connection-fast",
  concurrency: Number(process.env.ASSISTANT_TEST_JOBS ?? 2),
});
