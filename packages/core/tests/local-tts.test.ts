import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KOKORO_TTS_MODEL,
  KITTEN_TTS_MODEL,
  LocalTtsEngine,
} from "../src/speech/localTts.js";

const events: string[] = [];

function audibleSamples(sampleRate = 24_000): Float32Array {
  return Float32Array.from(
    { length: Math.floor(sampleRate * 0.1) },
    (_, index) => Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 0.2,
  );
}

class FakeWorker extends EventTarget {
  static instances: FakeWorker[] = [];
  terminated = false;
  respondToGenerate = true;
  respondToPrepare = true;
  generatedSamples = audibleSamples();
  generatedSampleRate = 24_000;
  generationError?: string;

  constructor() {
    super();
    FakeWorker.instances.push(this);
  }

  postMessage(message: { type: string; requestId?: string }): void {
    events.push(`worker:${message.type}`);
    queueMicrotask(() => {
      if (message.type === "prepare" && this.respondToPrepare) {
        this.dispatchEvent(new MessageEvent("message", { data: { type: "ready" } }));
      } else if (message.type === "generate" && this.respondToGenerate) {
        if (this.generationError) {
          this.dispatchEvent(new MessageEvent("message", {
            data: {
              type: "error",
              requestId: message.requestId,
              message: this.generationError,
            },
          }));
          return;
        }
        this.dispatchEvent(new MessageEvent("message", {
          data: {
            type: "audio",
            requestId: message.requestId,
            sampleRate: this.generatedSampleRate,
            audio: this.generatedSamples.buffer,
          },
        }));
      }
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

class FakeSource extends EventTarget {
  buffer: unknown;
  connectedTo?: unknown;
  started = false;
  stopped = false;

  connect(destination: unknown): void {
    this.connectedTo = destination;
  }

  startedAt = 0;

  start(when = 0): void {
    this.startedAt = when;
    FakeAudioContext.starts.push(when);
    events.push("source:start");
    this.started = true;
    const ended = () => this.dispatchEvent(new Event("ended"));
    if (FakeAudioContext.endOnMacrotask) setTimeout(ended, 0);
    else queueMicrotask(ended);
  }

  stop(): void {
    this.stopped = true;
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static unlockOnResume = true;
  static separateSources = false;
  static starts: number[] = [];
  static endOnMacrotask = false;
  destination = {};
  state: AudioContextState = "suspended";
  closed = false;
  createdBuffer?: {
    channels: number;
    length: number;
    sampleRate: number;
    copyToChannel: ReturnType<typeof vi.fn>;
  };
  source = new FakeSource();
  sources: FakeSource[] = [];

  constructor() {
    events.push("context:create");
    FakeAudioContext.instances.push(this);
  }

  async resume(): Promise<void> {
    events.push("context:resume");
    if (FakeAudioContext.unlockOnResume) this.state = "running";
  }

  createBuffer(channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    this.createdBuffer = { channels, length, sampleRate, copyToChannel: vi.fn(), getChannelData: () => data };
    return this.createdBuffer;
  }

  createBufferSource(): FakeSource {
    if (!FakeAudioContext.separateSources) return this.source;
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }

  async close(): Promise<void> {
    events.push("context:close");
    this.closed = true;
    this.state = "closed";
  }

  async decodeAudioData(bytes: ArrayBuffer) {
    events.push("context:decode");
    return { duration: 0.1, bytes };
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWorker.instances = [];
  FakeAudioContext.instances = [];
  FakeAudioContext.unlockOnResume = true;
  FakeAudioContext.separateSources = false;
  FakeAudioContext.starts = [];
  FakeAudioContext.endOnMacrotask = false;
  events.length = 0;
});

describe("local TTS engine", () => {
  it("lets the next tap recover when Web Audio never resolves resume", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    try {
      vi.spyOn(FakeAudioContext.prototype, "resume").mockImplementationOnce(() => new Promise<void>(() => {}));
      const engine = new LocalTtsEngine();
      const load = vi.fn(async () => new Uint8Array(100));
      const failed = expect(engine.playReceived(load)).rejects.toThrow("did not resume");
      await vi.advanceTimersByTimeAsync(5100);
      await failed;
      expect(load).not.toHaveBeenCalled();
      await engine.playReceived(load);
      expect(load).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("releases a stalled host clip and plays the next reply if ended never fires", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    try {
      vi.spyOn(FakeSource.prototype, "start").mockImplementationOnce(() => {});
      const engine = new LocalTtsEngine();
      const failed = expect(engine.playReceived(async () => new Uint8Array(100))).rejects.toThrow("stalled");
      await vi.advanceTimersByTimeAsync(3200);
      await failed;
      expect(FakeAudioContext.instances[0]!.source.stopped).toBe(true);
      await engine.playReceived(async () => new Uint8Array(100));
      expect(FakeAudioContext.instances[1]!.source.started).toBe(true);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("retains the audio context unlocked by Send across automatically played sentences and releases it on destroy", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    engine.activate();
    expect(events).toEqual(["context:create", "context:resume"]);
    await engine.playReceived(async () => new Uint8Array(100));
    await engine.playReceived(async () => new Uint8Array(100));
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]!.closed).toBe(false);
    engine.destroy();
    await vi.waitFor(() => expect(FakeAudioContext.instances[0]!.closed).toBe(true));
  });

  it("unlocks client audio before contacting the host and plays without a local worker", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    await engine.playReceived(async () => { events.push("host:request"); return new Uint8Array(100); });
    expect(events.indexOf("context:resume")).toBeLessThan(events.indexOf("host:request"));
    expect(FakeWorker.instances).toHaveLength(0);
    expect(FakeAudioContext.instances[0]!.source.started).toBe(true);
    expect(FakeAudioContext.instances[0]!.closed).toBe(true);
    expect(engine.snapshot.phase).toBe("ready");
  });

  it("prepares the platform playback output inside the gesture, before Web Audio and the host request", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    let finishOutput!: () => void;
    const engine = new LocalTtsEngine(undefined, { prepareOutput: () => {
      events.push("output:prepare");
      return new Promise<void>(resolve => { finishOutput = () => { events.push("output:ready"); resolve(); }; });
    } });
    const work = engine.playReceived(async () => { events.push("host:request"); return new Uint8Array(100); });
    expect(events.slice(0, 2)).toEqual(["output:prepare", "context:create"]);
    await Promise.resolve(); await Promise.resolve();
    expect(events).not.toContain("host:request");
    finishOutput();
    await work;
    expect(events.indexOf("output:ready")).toBeLessThan(events.indexOf("source:start"));
    expect(FakeAudioContext.instances[0]!.source.started).toBe(true);
  });

  it("still plays when platform output preparation fails", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine(undefined, { prepareOutput: () => Promise.reject(new Error("session busy")) });
    await engine.playReceived(async () => new Uint8Array(100));
    expect(FakeAudioContext.instances[0]!.source.started).toBe(true);
    const throwing = new LocalTtsEngine(undefined, { prepareOutput: () => { throw new Error("unsupported"); } });
    throwing.activate();
    expect(FakeAudioContext.instances).toHaveLength(2);
  });

  it("stops a host request and prevents late audio from playing", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    let done!: (bytes: Uint8Array<ArrayBuffer>) => void, signal!: AbortSignal;
    let start!: () => void; const started = new Promise<void>(resolve => { start = resolve; });
    const work = engine.playReceived(async input => {
      signal = input; start(); return new Promise(resolve => { done = resolve; });
    });
    const rejection = expect(work).rejects.toThrow("cancelled");
    await started; await engine.stop(); expect(signal.aborted).toBe(true);
    done(new Uint8Array(100)); await rejection;
    expect(FakeAudioContext.instances[0]!.source.started).toBe(false);
    expect(FakeAudioContext.instances[0]!.closed).toBe(true);
  });
  it("pins the open-license lightweight model manifest", () => {
    expect(KITTEN_TTS_MODEL).toMatchObject({
      id: "KittenML/kitten-tts-nano-0.8-int8",
      license: "Apache-2.0",
      sampleRate: 24_000,
      downloadBytes: 27_648_873,
    });
    expect(KITTEN_TTS_MODEL.revision).toHaveLength(40);
    expect(KITTEN_TTS_MODEL.voices).toContain("Jasper");
    expect(KOKORO_TTS_MODEL).toMatchObject({
      id: "hexgrad/Kokoro-82M",
      license: "Apache-2.0",
      parameters: 82_000_000,
      downloadBytes: 92_883_356,
      defaultVoice: "af_heart",
    });
    expect(KOKORO_TTS_MODEL.revision).toHaveLength(40);
    expect(KOKORO_TTS_MODEL.modelSha256).toHaveLength(64);
  });

  it("unlocks Web Audio before asynchronous model work and plays exact PCM", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();

    await engine.play("Hello from the local playback device.", "Jasper", 1, "kitten");

    const context = FakeAudioContext.instances[0]!;
    const worker = FakeWorker.instances[0]!;
    expect(events.indexOf("context:create")).toBeLessThan(events.indexOf("worker:prepare"));
    expect(events.indexOf("context:resume")).toBeLessThan(events.indexOf("worker:prepare"));
    expect(context.createdBuffer).toMatchObject({
      channels: 1,
      length: worker.generatedSamples.length,
      sampleRate: worker.generatedSampleRate,
    });
    expect(context.createdBuffer?.copyToChannel).toHaveBeenCalledTimes(1);
    expect(context.createdBuffer?.copyToChannel.mock.calls[0]?.[0]).toEqual(worker.generatedSamples);
    expect(context.source.connectedTo).toBe(context.destination);
    expect(context.source.started).toBe(true);
    expect(context.closed).toBe(true);
    expect(engine.snapshot.phase).toBe("ready");
  });

  it.each([
    {
      name: "silent",
      samples: new Float32Array(2_400),
      sampleRate: 24_000,
      error: "silent audio",
    },
    {
      name: "truncated",
      samples: new Float32Array([0.2]),
      sampleRate: 24_000,
      error: "incomplete audio",
    },
    {
      name: "non-finite",
      samples: Float32Array.from({ length: 2_400 }, (_, index) => index === 10 ? Number.NaN : 0.2),
      sampleRate: 24_000,
      error: "invalid audio",
    },
    {
      name: "unsupported-rate",
      samples: audibleSamples(4_000),
      sampleRate: 4_000,
      error: "unsupported sample rate",
    },
  ])("rejects $name PCM and closes its playback context", async ({ samples, sampleRate, error }) => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    await engine.prepare("kitten");
    FakeWorker.instances[0]!.generatedSamples = samples;
    FakeWorker.instances[0]!.generatedSampleRate = sampleRate;

    await expect(engine.play("Validate the generated waveform.", "Jasper", 1, "kitten")).rejects.toThrow(error);

    expect(FakeAudioContext.instances[0]?.closed).toBe(true);
    expect(engine.snapshot).toMatchObject({ phase: "error" });
  });

  it("surfaces worker generation failure and closes the unlocked context", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    await engine.prepare("kitten");
    FakeWorker.instances[0]!.generationError = "Deterministic synthesis failure.";

    await expect(engine.play("This generation should fail.", "Jasper", 1, "kitten")).rejects.toThrow(
      "Deterministic synthesis failure.",
    );

    expect(FakeAudioContext.instances[0]?.closed).toBe(true);
    expect(engine.snapshot).toEqual({
      phase: "error",
      message: "Deterministic synthesis failure.",
    });
  });

  it("reports a recoverable error when the platform keeps Web Audio suspended", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    FakeAudioContext.unlockOnResume = false;
    const engine = new LocalTtsEngine();

    await expect(engine.play("Audio needs an active output context.", "Jasper", 1, "kitten")).rejects.toThrow(
      "Tap play again to allow audio",
    );

    expect(FakeWorker.instances).toHaveLength(0);
    expect(FakeAudioContext.instances[0]?.closed).toBe(true);
    expect(engine.snapshot.phase).toBe("error");
  });

  it("terminates in-flight generation immediately on stop", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    await engine.prepare("kitten");
    FakeWorker.instances[0]!.respondToGenerate = false;
    const playback = engine.play("This request will be cancelled.", "Jasper", 1, "kitten");
    await vi.waitFor(() => expect(engine.snapshot.phase).toBe("generating"));
    await engine.stop();
    await expect(playback).rejects.toMatchObject({ name: "AbortError" });
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(FakeAudioContext.instances[0]?.closed).toBe(true);
  });

  it("cancels stale generation while allowing the newest playback to finish", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const engine = new LocalTtsEngine();
    await engine.prepare("kitten");
    FakeWorker.instances[0]!.respondToGenerate = false;
    const stalePlayback = engine.play("This stale request should be cancelled.", "Jasper", 1, "kitten");
    await vi.waitFor(() => expect(engine.snapshot.phase).toBe("generating"));

    const currentPlayback = engine.play("This newest request should play.", "Jasper", 1, "kitten");

    await expect(stalePlayback).rejects.toMatchObject({ name: "AbortError" });
    await expect(currentPlayback).resolves.toBeUndefined();
    expect(FakeWorker.instances).toHaveLength(2);
    expect(FakeWorker.instances[0]?.terminated).toBe(true);
    expect(engine.snapshot.phase).toBe("ready");
  });
});

describe("speech render failure and recovery", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("fails a render that never answers, discards its worker, and the next reply still plays", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    const engine = new LocalTtsEngine();
    await engine.prepare("kitten");
    FakeWorker.instances[0]!.respondToGenerate = false;
    const hung = engine.play("A reply whose render never returns.", "Jasper", 1, "kitten");
    const failed = expect(hung).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    expect(FakeWorker.instances[0]!.terminated).toBe(true);
    expect(engine.snapshot.phase).toBe("error");
    await engine.play("The next reply still plays.", "Jasper", 1, "kitten");
    expect(FakeWorker.instances).toHaveLength(2);
    expect(FakeAudioContext.instances.at(-1)!.source.started).toBe(true);
    expect(engine.snapshot.phase).toBe("ready");
  });

  it("clears the render deadline once audio arrives, so a slow but answered render is not failed", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    const engine = new LocalTtsEngine();
    await engine.prepare("kitten");
    const playback = engine.play("A reply that renders in time.", "Jasper", 1, "kitten");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(playback).resolves.toBeUndefined();
    expect(FakeWorker.instances[0]!.terminated).toBe(false);
  });

  it.each([false, true])("tells the host whether speech is automatic (automatic=%s) so read-aloud and reply playback stay distinct", async automatic => {
    const native = {
      prepare: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      play: vi.fn(async (_text: string, _speed: number, _signal: AbortSignal, onPlaying: () => void) => { onPlaying(); }),
    };
    const engine = new LocalTtsEngine(native);
    await engine.play("Read this aloud.", "Jasper", 1, "omnivoice", automatic);
    expect(native.play.mock.calls[0]?.[4]).toBe(automatic);
    expect(engine.snapshot.phase).toBe("ready");
  });
});

it.each(["omnivoice", "pocket"] as const)("routes %s through native speech and fences playback callbacks after cancellation", async model => {
  let finish: (() => void) | undefined;
  let started: (() => void) | undefined;
  let signal: AbortSignal | undefined;
  const native = {
    prepare: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    play: vi.fn((_text: string, _speed: number, current: AbortSignal, onPlaying: () => void, _automatic?: boolean, _model?: string) => {
      signal = current; started = onPlaying;
      return new Promise<void>(resolve => { finish = resolve; });
    }),
  };
  const engine = new LocalTtsEngine(native);
  await engine.prepare(model);
  const playback = model === "omnivoice" ? engine.play("Hey Morgan!") : engine.play("Hey Morgan!", "Jasper", 1, model);
  const rejected = expect(playback).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(native.play).toHaveBeenCalledOnce());
  expect(native.prepare).toHaveBeenCalledWith(model);
  expect(native.play.mock.calls[0]?.[5]).toBe(model);
  expect(FakeWorker.instances).toHaveLength(0);
  started?.();
  expect(engine.snapshot.phase).toBe("playing");
  await engine.stop();
  expect(signal?.aborted).toBe(true);
  started?.(); finish?.();
  await rejected;
  expect(engine.snapshot.phase).toBe("ready");
});

it("fails visibly if the native default is unavailable rather than selecting another voice", async () => {
  const engine = new LocalTtsEngine();
  await expect(engine.play("Hey Morgan!")).rejects.toThrow("OmniVoice requires");
  expect(FakeWorker.instances).toHaveLength(0);
});

it.each([
  { navigator: { deviceMemory: 2 }, message: "at least 4 GB" },
  { navigator: { deviceMemory: 8, storage: { estimate: async () => ({ quota: 400_000_000, usage: 0 }) } }, message: "free storage" },
])("rejects insufficient client resources before downloading Pocket TTS ($message)", async ({ navigator, message }) => {
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("Worker", FakeWorker);
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const engine = new LocalTtsEngine();
  await expect(engine.prepare("pocket")).rejects.toThrow(message);
  expect(fetch).not.toHaveBeenCalled();
  expect(FakeWorker.instances).toHaveLength(0);
  expect(engine.snapshot.phase).toBe("error");
});

it("cancels an unfinished model preparation and allows a retry", async () => {
  vi.stubGlobal("Worker", FakeWorker);
  const engine = new LocalTtsEngine();
  const preparing = engine.prepare("kitten");
  FakeWorker.instances[0]!.respondToPrepare = false;
  const cancelled = expect(preparing).rejects.toMatchObject({ name: "AbortError" });
  await engine.stop(); await cancelled;
  expect(FakeWorker.instances[0]!.terminated).toBe(true);
  await engine.prepare("kitten");
  expect(engine.snapshot.phase).toBe("ready");
});

describe("host speech that never arrives", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("abandons a host clip that never arrives and plays the next reply", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    const engine = new LocalTtsEngine();
    const hung = engine.playReceived(() => new Promise<Uint8Array<ArrayBuffer>>(() => undefined));
    const failed = expect(hung).rejects.toThrow("did not arrive");
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    expect(engine.snapshot.phase).toBe("error");
    await engine.playReceived(async () => new Uint8Array(100));
    expect(FakeAudioContext.instances.at(-1)!.source.started).toBe(true);
    expect(engine.snapshot.phase).toBe("ready");
  });

  it("gives a long manual read-aloud time to render before abandoning it", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    const engine = new LocalTtsEngine();
    let deliver!: (bytes: Uint8Array<ArrayBuffer>) => void;
    const long = engine.playReceived(() => new Promise<Uint8Array<ArrayBuffer>>(resolve => { deliver = resolve; }), 3000);
    await vi.advanceTimersByTimeAsync(90_000); // well past the short-clip budget
    deliver(new Uint8Array(100));
    await long;
    expect(FakeAudioContext.instances.at(-1)!.source.started).toBe(true);
    const hung = engine.playReceived(() => new Promise<Uint8Array<ArrayBuffer>>(() => undefined), 3000);
    const failed = expect(hung).rejects.toThrow("did not arrive");
    await vi.advanceTimersByTimeAsync(180_000);
    await failed;
  });

  it("plays the first audible call chunk before the rest of the clause arrives, in order", async () => {
    vi.useRealTimers();
    vi.stubGlobal("AudioContext", FakeAudioContext);
    FakeAudioContext.separateSources = true;
    FakeAudioContext.endOnMacrotask = true;
    const engine = new LocalTtsEngine();
    const phases: string[] = [];
    engine.subscribe(state => { if (state.phase === "playing") phases.push(state.phase); });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const chunk = (sample: number) => {
      const bytes = new Uint8Array(480);
      const view = new DataView(bytes.buffer);
      for (let index = 0; index < bytes.byteLength; index += 2) view.setInt16(index, sample, true);
      return bytes;
    };
    const work = engine.playStreamed(async (_signal, player) => {
      player.append(chunk(2000));
      await gate;
      player.append(chunk(1000));
      player.finish();
    });
    await vi.waitFor(() => expect(phases).toContain("playing"));
    const context = FakeAudioContext.instances.at(-1)!;
    expect(context.sources.map(source => source.startedAt)).toEqual([0]);
    release();
    await work;
    expect(FakeAudioContext.starts[1]).toBeCloseTo(240 / 24_000);
    await engine.stop();
  });
});
