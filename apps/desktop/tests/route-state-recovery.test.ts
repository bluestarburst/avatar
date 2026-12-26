import { afterEach, describe, expect, it } from "vitest";
import {
  observeMemory, observeTurn, observedFootprint, observedPerformance, recordRoute, resetRouteStateForTests,
} from "../src/settings/routeState.ts";

afterEach(() => {
  resetRouteStateForTests();
});

describe("routeState recovery measurements", () => {
  it("keeps the best tokens/s and warmest first-token time from the last five replies", () => {
    recordRoute("assistant-companion", { kind: "local", deviceId: "pc", engine: "llamacpp", model: "qwen4" }, 1_000);
    observeTurn("assistant-companion", { tokensPerSecond: 40, durationMs: 2_000, decodeDurationMs: 1_100 });
    observeTurn("assistant-companion", { tokensPerSecond: 12, durationMs: 5_000, decodeDurationMs: 1_000 });
    observeTurn("assistant-companion", { tokensPerSecond: 95, durationMs: 1_400, decodeDurationMs: 1_050 });
    expect(observedPerformance("llamacpp", "qwen4")).toEqual({
      tokensPerSecond: 95,
      firstTokenMs: 350,
    });
  });

  it("never judges a model by the reply that had to load it again after an idle spell", () => {
    const hour = 60 * 60_000;
    const cold = { tokensPerSecond: 90, durationMs: 21_000, decodeDurationMs: 1_000 };
    recordRoute("assistant-companion", { kind: "local", deviceId: "pc", engine: "strata", model: "qwen4" }, 0);
    observeTurn("assistant-companion", cold, hour);
    observeTurn("assistant-companion", cold, 2 * hour);
    expect(observedPerformance("strata", "qwen4")).toEqual({ tokensPerSecond: 90 });
    observeTurn("assistant-companion", { tokensPerSecond: 80, durationMs: 1_300, decodeDurationMs: 1_000 }, 2 * hour + 60_000);
    expect(observedPerformance("strata", "qwen4").firstTokenMs).toBe(300);
  });

  it("records a model's GPU footprint from a lone load, then treats need as zero while loaded", () => {
    observeMemory({
      freeBytes: 18 * 1024 ** 3,
      models: [{ engine: "llamacpp", model: "qwen4", loaded: false }],
    });
    observeMemory({
      freeBytes: 14 * 1024 ** 3,
      models: [{ engine: "llamacpp", model: "qwen4", loaded: true, grantedContextTokens: 131_072 }],
    });
    expect(observedFootprint("llamacpp", "qwen4")).toBe(4 * 1024 ** 3);
    expect(observedPerformance("llamacpp", "qwen4").contextTokens).toBe(131_072);
  });
});
