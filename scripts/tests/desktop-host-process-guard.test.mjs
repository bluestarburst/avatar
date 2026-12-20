import assert from "node:assert/strict";
import test from "node:test";
import {
  competingDesktopHostMessage,
  findCompetingDesktopHosts,
} from "../lib/desktop-host-process-guard.mjs";

test("finds exact native desktop host processes without matching scripts", () => {
  const hosts = findCompetingDesktopHosts(`
  101 /Applications/Avatar.app/Contents/MacOS/assistant-desktop
  202 /workspace/target/debug/assistant-desktop
  303 node scripts/desktop-native-debug.mjs
  404 rg assistant-desktop
  `);

  assert.deepEqual(hosts.map(({ processId }) => processId), ["101", "202"]);
});

test("returns no competitors for an unrelated process table", () => {
  assert.deepEqual(findCompetingDesktopHosts(`
  101 /usr/bin/login
  202 node scripts/desktop-native-debug.mjs
  `), []);
});

test("reports every conflicting process id without exposing arguments", () => {
  const message = competingDesktopHostMessage([
    { processId: "101", line: "101 assistant-desktop --secret=value" },
    { processId: "202", line: "202 assistant-desktop" },
  ]);

  assert.match(message, /PID 101, 202/u);
  assert.doesNotMatch(message, /secret/u);
});
