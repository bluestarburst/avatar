// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  getSpeechModelStatus: vi.fn(),
  installSpeechModel: vi.fn(),
  transcribeLocalSamples: vi.fn(),
  beginLocalSpeechPartial: vi.fn(),
  appendLocalSpeechPartial: vi.fn(),
  cancelLocalSpeechPartial: vi.fn(),
}));

vi.mock("../src/tauriBridge.js", () => bridge);

import { LocalSpeechEngine } from "../src/localSpeechEngine.js";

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

class FakeAudioNode {
  connectedTo?: unknown;
  disconnected = false;

  connect(destination: unknown): void {
    this.connectedTo = destination;
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeProcessor extends FakeAudioNode {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null = null;
}

class FakeGain extends FakeAudioNode {
  gain = { value: 1 };
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  destination = {};
  sampleRate = 16_000;
  source = new FakeAudioNode();
  processor = new FakeProcessor();
  gain = new FakeGain();
  closed = false;

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource(): FakeAudioNode {
    return this.source;
  }

  createScriptProcessor(): FakeProcessor {
    return this.processor;
  }

  createGain(): FakeGain {
    return this.gain;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function emitSamples(processor: FakeProcessor, values: number[]): void {
  processor.onaudioprocess?.({
    inputBuffer: {
      getChannelData: () => Float32Array.from(values),
    },
  } as unknown as AudioProcessingEvent);
}

beforeEach(() => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
  FakeAudioContext.instances = [];
  bridge.getSpeechModelStatus.mockReset();
  bridge.installSpeechModel.mockReset();
  bridge.transcribeLocalSamples.mockReset();
  bridge.beginLocalSpeechPartial.mockReset().mockResolvedValue(undefined);
  bridge.appendLocalSpeechPartial.mockReset().mockResolvedValue(null);
  bridge.cancelLocalSpeechPartial.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("desktop local speech engine", () => {
  it("installs the pinned model only when it is not ready", async () => {
    bridge.getSpeechModelStatus.mockResolvedValueOnce({ ...readyStatus, ready: false });
    bridge.installSpeechModel.mockResolvedValueOnce(readyStatus);
    const engine = new LocalSpeechEngine();

    await expect(engine.prepare()).resolves.toEqual(readyStatus);

    expect(bridge.getSpeechModelStatus).toHaveBeenCalledOnce();
    expect(bridge.installSpeechModel).toHaveBeenCalledOnce();
  });

  it("captures deterministic mono PCM, releases audio resources, and trims the transcript", async () => {
    const track = { stop: vi.fn() };
    const stream = { getTracks: () => [track] };
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });
    bridge.transcribeLocalSamples.mockResolvedValueOnce({
      text: "  deterministic transcript  ",
      sampleRate: 16_000,
      sampleCount: 5,
    });
    const engine = new LocalSpeechEngine();

    await engine.start();
    const context = FakeAudioContext.instances[0]!;
    emitSamples(context.processor, [0.1, -0.2, 0.3]);
    emitSamples(context.processor, [0.4, -0.5]);
    const transcript = await engine.stopAndTranscribe();

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    expect(bridge.transcribeLocalSamples).toHaveBeenCalledWith(
      16_000,
      expect.toSatisfy((samples: number[]) =>
        samples.length === 5
        && Math.abs(samples[0]! - 0.1) < 1e-6
        && Math.abs(samples[4]! + 0.5) < 1e-6),
    );
    expect(transcript).toBe("deterministic transcript");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.source.disconnected).toBe(true);
    expect(context.processor.disconnected).toBe(true);
    expect(context.gain.disconnected).toBe(true);
    expect(context.closed).toBe(true);
    expect(engine.recording).toBe(false);
  });

  it("cancels capture without sending microphone audio to transcription", async () => {
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    const engine = new LocalSpeechEngine();
    await engine.start();

    await engine.cancel();

    expect(track.stop).toHaveBeenCalledOnce();
    expect(bridge.transcribeLocalSamples).not.toHaveBeenCalled();
    expect(engine.recording).toBe(false);
  });

  it("publishes live partial text while recording and clears native partial state on stop", async () => {
    vi.useFakeTimers();
    try {
      const track = { stop: vi.fn() };
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
      });
      bridge.appendLocalSpeechPartial.mockResolvedValueOnce({
        text: "  hello  ", sampleRate: 16_000, sampleCount: 4_096,
      });
      bridge.transcribeLocalSamples.mockResolvedValueOnce({
        text: "hello world", sampleRate: 16_000, sampleCount: 4_096,
      });
      const engine = new LocalSpeechEngine();
      const partials: string[] = [];
      engine.onPartial = text => partials.push(text);
      await engine.start();
      expect(bridge.beginLocalSpeechPartial).toHaveBeenCalledOnce();
      const context = FakeAudioContext.instances[0]!;
      emitSamples(context.processor, Array.from({ length: 4_096 }, () => 0.1));
      await vi.advanceTimersByTimeAsync(750);
      expect(partials).toEqual(["hello"]);
      expect(bridge.appendLocalSpeechPartial).toHaveBeenCalledWith(16_000, expect.any(Array));
      await expect(engine.stopAndTranscribe()).resolves.toBe("hello world");
      expect(bridge.cancelLocalSpeechPartial).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when capture is unavailable or inactive", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });
    const engine = new LocalSpeechEngine();

    await expect(engine.start()).rejects.toThrow("does not expose microphone capture");
    await expect(engine.stopAndTranscribe()).rejects.toThrow("Microphone capture is not active");
  });
});
