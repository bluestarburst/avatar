// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => tauri);

import { MobileLocalSpeechEngine } from "../src/localSpeechEngine.js";

const readyStatus = {
  modelId: "sherpa-onnx-moonshine-tiny-en-int8",
  installed: true,
  ready: true,
  archiveBytes: 107_600_538,
  sha256: "d".repeat(64),
  license: "MIT",
  language: "en",
  message: "Ready.",
};

function mockInvoke(responses: Record<string, unknown>): void {
  tauri.invoke.mockImplementation(async (command: string) => {
    const response = responses[command];
    if (response instanceof Error) throw response;
    return response;
  });
}

beforeEach(() => {
  tauri.invoke.mockReset();
  Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__TAURI_INTERNALS__");
  vi.unstubAllGlobals();
});

describe("mobile local speech engine", () => {
  it("checks storage and installs the local model before capture", async () => {
    const notReady = { ...readyStatus, installed: false, ready: false };
    mockInvoke({
      assistant_mobile_speech_status: notReady,
      assistant_mobile_speech_install: readyStatus,
      "plugin:local-audio|start_capture": undefined,
    });
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          quota: readyStatus.archiveBytes * 4,
          usage: readyStatus.archiveBytes,
        }),
      },
    });
    const engine = new MobileLocalSpeechEngine();

    await engine.start();

    expect(tauri.invoke.mock.calls.map(([command]) => command)).toEqual([
      "assistant_mobile_speech_status",
      "assistant_mobile_speech_install",
      "plugin:local-audio|start_capture",
    ]);
    expect(tauri.invoke).toHaveBeenLastCalledWith("plugin:local-audio|start_capture", {
      request: { maxSeconds: 30 },
    });
    expect(engine.recording).toBe(true);
  });

  it("rejects installation deterministically when available storage is too low", async () => {
    mockInvoke({
      assistant_mobile_speech_status: { ...readyStatus, installed: false, ready: false },
    });
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: {
        estimate: vi.fn().mockResolvedValue({
          quota: readyStatus.archiveBytes * 2,
          usage: readyStatus.archiveBytes,
        }),
      },
    });
    const engine = new MobileLocalSpeechEngine();

    await expect(engine.prepare()).rejects.toThrow("Not enough local storage");

    expect(tauri.invoke).not.toHaveBeenCalledWith("assistant_mobile_speech_install");
  });

  it("returns a trimmed native transcript and closes the capture state", async () => {
    mockInvoke({
      assistant_mobile_speech_status: readyStatus,
      "plugin:local-audio|start_capture": undefined,
      assistant_mobile_speech_transcribe: {
        text: "  device-local words  ",
        sampleRate: 16_000,
        sampleCount: 4_800,
      },
    });
    const engine = new MobileLocalSpeechEngine();

    await engine.start();
    await expect(engine.stopAndTranscribe()).resolves.toBe("device-local words");

    expect(engine.recording).toBe(false);
  });

  it.each([
    { text: "", sampleRate: 16_000, sampleCount: 4_800 },
    { text: "too short", sampleRate: 16_000, sampleCount: 2_879 },
  ])("rejects unusable native transcripts without leaving capture active", async (transcript) => {
    mockInvoke({
      assistant_mobile_speech_status: readyStatus,
      "plugin:local-audio|start_capture": undefined,
      assistant_mobile_speech_transcribe: transcript,
    });
    const engine = new MobileLocalSpeechEngine();
    await engine.start();

    await expect(engine.stopAndTranscribe()).rejects.toThrow("No speech was detected");

    expect(engine.recording).toBe(false);
  });

  it("publishes live partial text while capturing and stops polling after cancellation", async () => {
    vi.useFakeTimers();
    try {
      mockInvoke({
        assistant_mobile_speech_status: readyStatus,
        "plugin:local-audio|start_capture": undefined,
        assistant_mobile_speech_partial: { text: "  live words  ", sampleRate: 16_000, sampleCount: 4_800 },
        assistant_mobile_speech_cancel_install: undefined,
        "plugin:local-audio|cancel_capture": undefined,
      });
      const engine = new MobileLocalSpeechEngine();
      const partials: string[] = [];
      engine.onPartial = text => partials.push(text);
      await engine.start();
      await vi.advanceTimersByTimeAsync(750);
      expect(partials).toEqual(["live words"]);
      expect(tauri.invoke).toHaveBeenCalledWith("assistant_mobile_speech_partial");
      await engine.cancel();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(partials).toEqual(["live words"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels both model installation and active microphone capture", async () => {
    mockInvoke({
      assistant_mobile_speech_status: readyStatus,
      "plugin:local-audio|start_capture": undefined,
      assistant_mobile_speech_cancel_install: undefined,
      "plugin:local-audio|cancel_capture": undefined,
    });
    const engine = new MobileLocalSpeechEngine();
    await engine.start();

    await engine.cancel();

    expect(tauri.invoke).toHaveBeenCalledWith("assistant_mobile_speech_cancel_install");
    expect(tauri.invoke).toHaveBeenCalledWith("plugin:local-audio|cancel_capture");
    expect(engine.recording).toBe(false);
  });

  it("does not expose local speech outside a native app", async () => {
    Reflect.deleteProperty(globalThis, "__TAURI_INTERNALS__");
    const engine = new MobileLocalSpeechEngine();

    await expect(engine.prepare()).rejects.toThrow("native mobile app");
    expect(tauri.invoke).not.toHaveBeenCalled();
  });
});
