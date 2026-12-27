import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (command: string, _args?: unknown) => command === "assistant_mobile_platform" ? "ios" : undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke, addPluginListener: async () => ({ unregister: async () => undefined }) }));

import { createCallAudio, writeLockKeepsCall } from "../src/callAudio.js";

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); } });
});
afterEach(() => { vi.unstubAllGlobals(); invoke.mockClear(); });

async function startedWith() {
  await createCallAudio(async () => ({ peerId: "peer", avenueId: "avenue" })).start("call", () => undefined, () => undefined);
  return invoke.mock.calls.filter(([command]) => command === "assistant_mobile_voice_stream").at(-1)?.[1];
}

it("keeps a call going through the side button unless the owner chose the iPhone call screen", async () => {
  expect(await startedWith()).toMatchObject({ callScreen: false });
  writeLockKeepsCall(false);
  expect(await startedWith()).toMatchObject({ callScreen: true });
  writeLockKeepsCall(true);
  expect(await startedWith()).toMatchObject({ callScreen: false });
});
