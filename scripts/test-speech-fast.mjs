#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundedChecks } from "./lib/parallel-checks.mjs";

const assistantRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
// Launch the package runner directly. Windows cannot spawn a .cmd shim without a shell.
function vitest(label, project, ...args) {
  return {
    label, command: process.execPath,
    args: [resolve(assistantRoot, project, "node_modules/vitest/vitest.mjs"),
      "run", "--root", resolve(assistantRoot, project), "--reporter=dot", ...args],
  };
}
const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";

await runBoundedChecks({
  cwd: assistantRoot,
  prefix: "speech-fast",
  concurrency: Number(process.env.ASSISTANT_TEST_JOBS ?? 2),
  checks: [
    vitest("TTS queue, PCM, cancellation and host audio delivery", "packages/core",
      "tests/local-tts.test.ts", "tests/response-speech.test.ts", "tests/message-speech.test.ts",
      "tests/pocket-speech-chunks.test.ts", "tests/call-floor.test.ts"),
    vitest("desktop microphone, call lifecycle and controls", "apps/desktop",
      "tests/local-speech-engine.test.ts", "tests/native-voice-session.test.ts",
      "tests/native-voice-controls.test.tsx", "tests/hermes-voice-projection.test.ts", "tests/desktop-call-speech.test.ts"),
    vitest("desktop voice startup, read aloud and automatic playback", "apps/desktop",
      "tests/desktop-ui.test.tsx", "-t", "warms installed speech|Pocket auto-read|cancels pending native speech|speaks its own call"),
    vitest("mobile microphone, audio queue and call recovery", "apps/mobile",
      "tests/local-speech-engine.test.ts", "tests/mobile-voice-call.test.ts", "tests/client-tts-resources.test.ts"),
    vitest("mobile manual, preview, automatic and in-call playback", "apps/mobile",
      "tests/mobile-ui.test.tsx", "-t", "speech output"),
    {
      label: "Moonshine capture validation and pinned manifest",
      command: cargo,
      args: ["test", "--manifest-path", "crates/local-speech/Cargo.toml"],
    },
    {
      label: "native mobile local-audio bridge",
      command: cargo,
      args: ["test", "--manifest-path", "crates/tauri-plugin-local-audio/Cargo.toml"],
    },
  ],
});
