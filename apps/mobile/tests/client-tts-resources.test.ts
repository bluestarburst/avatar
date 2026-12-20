import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { checkPocketResources, preparePlaybackOutput } from "../src/clientTts.js";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each([
  { memory: { physicalBytes: 36 * 1024 ** 3, availableBytes: null }, allowed: true },
  { memory: { physicalBytes: null, availableBytes: null }, allowed: true },
  { memory: { physicalBytes: 2 * 1024 ** 3, availableBytes: null }, allowed: false },
  { memory: { physicalBytes: 8 * 1024 ** 3, availableBytes: 512 * 1024 ** 2 }, allowed: false },
])("admits unknown measurements but rejects known insufficient memory: $memory", async ({ memory, allowed }) => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockResolvedValue(memory);
  if (allowed) await expect(checkPocketResources()).resolves.toBeUndefined();
  else await expect(checkPocketResources()).rejects.toThrow("enough free memory");
});

it("selects a playback audio session before speech, but leaves a live call's session alone", async () => {
  const audioSession = { type: "auto" };
  vi.stubGlobal("navigator", { audioSession });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockResolvedValue({ configured: true, category: "AVAudioSessionCategoryPlayback" });
  const prepared = preparePlaybackOutput(false);
  // Synchronous, so the type is set inside the tap before Web Audio starts.
  expect(audioSession.type).toBe("playback");
  await prepared;
  expect(invoke).toHaveBeenCalledWith("plugin:local-audio|prepare_playback");

  vi.mocked(invoke).mockClear();
  await preparePlaybackOutput(true);
  expect(audioSession.type).toBe("auto");
  expect(invoke).not.toHaveBeenCalled();
});

it("does not block playback when the native session cannot be prepared", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  vi.mocked(invoke).mockRejectedValue(new Error("busy"));
  await expect(preparePlaybackOutput(false)).resolves.toBeUndefined();
});
