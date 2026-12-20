import { describe, expect, it } from "vitest";
import { chooseRoute, DEFAULT_DYNAMIC_FLOORS, type RouteCandidate } from "../src/conversation/workspaceClient.js";

const GB = 1024 ** 3;
const model = (name: string, needGb?: number, extra: Partial<RouteCandidate<string>> = {}): RouteCandidate<string> =>
  ({ entry: name, ...(needGb === undefined ? {} : { needBytes: needGb * GB }), ...extra });
const large = model("large", 20, { performance: { firstTokenMs: 180, tokensPerSecond: 105, contextTokens: 128 * 1024 } });
const inkling = model("inkling", 16, { performance: { contextTokens: 64 * 1024 } });
const small = model("qwen3.5-4b", 4);
const pick = (input: Parameters<typeof chooseRoute<string>>[0]) => {
  const decision = chooseRoute(input);
  return decision && { entry: input.candidates[decision.index]!.entry, reason: decision.reason };
};

describe("chooseRoute", () => {
  it("skips a model that does not fit free GPU memory unless the entry runs slowly by choice", () => {
    expect(pick({ candidates: [large, inkling, small], freeBytes: 18 * GB, nowMs: 0 })).toEqual({ entry: "inkling", reason: "fits" });
    expect(pick({ candidates: [{ ...large, whenShort: "slow" }, inkling], freeBytes: 18 * GB, nowMs: 0 })).toEqual({ entry: "large", reason: "slow" });
    expect(pick({ candidates: [large, inkling], freeBytes: 2 * GB, nowMs: 0 })).toEqual({ entry: "inkling", reason: "last" });
    expect(pick({ candidates: [large], nowMs: 0 })).toEqual({ entry: "large", reason: "fits" });
  });

  it("dynamic mode keeps the best model that meets the floors, then shrinks to the best that fits", () => {
    const floors = DEFAULT_DYNAMIC_FLOORS;
    expect(pick({ candidates: [large, inkling, small], freeBytes: 22 * GB, floors, nowMs: 0 })).toEqual({ entry: "large", reason: "fits" });
    // Inkling serves 64K, under the 128K floor; the 4B model has no measurements yet, so it passes.
    expect(pick({ candidates: [large, inkling, small], freeBytes: 18 * GB, floors, nowMs: 0 })).toEqual({ entry: "qwen3.5-4b", reason: "fits" });
    const slowSmall = { ...small, performance: { tokensPerSecond: 12 } };
    expect(pick({ candidates: [large, inkling, slowSmall], freeBytes: 18 * GB, floors, nowMs: 0 })).toEqual({ entry: "inkling", reason: "floor" });
    expect(pick({ candidates: [large, inkling, slowSmall], freeBytes: 1 * GB, floors, nowMs: 0 })).toEqual({ entry: "qwen3.5-4b", reason: "last" });
  });

  it("switches down at once when memory runs out but waits for headroom and dwell before switching up", () => {
    const candidates = [large, inkling, small];
    const onLarge = { index: 0, sinceMs: 0 };
    expect(pick({ candidates, freeBytes: 10 * GB, current: onLarge, nowMs: 1_000 })).toEqual({ entry: "qwen3.5-4b", reason: "fits" });
    const onSmall = { index: 2, sinceMs: 0 };
    // The large model fits with 0.5 GB to spare: not enough headroom to switch up.
    expect(pick({ candidates, freeBytes: 20.5 * GB, current: onSmall, nowMs: 10 * 60_000 })).toEqual({ entry: "qwen3.5-4b", reason: "held" });
    // Room for the large model, but the last switch was a minute ago.
    expect(pick({ candidates, freeBytes: 23 * GB, current: onSmall, nowMs: 60_000 })).toEqual({ entry: "qwen3.5-4b", reason: "held" });
    expect(pick({ candidates, freeBytes: 23 * GB, current: onSmall, nowMs: 4 * 60_000 })).toEqual({ entry: "large", reason: "fits" });
  });

  it("leaves a model that misses the speed floor only after it has settled", () => {
    const floors = DEFAULT_DYNAMIC_FLOORS;
    const slowLarge = { ...large, performance: { ...large.performance, tokensPerSecond: 20 } };
    const candidates = [slowLarge, small];
    expect(pick({ candidates, freeBytes: 22 * GB, floors, current: { index: 0, sinceMs: 0 }, nowMs: 60_000 })).toEqual({ entry: "large", reason: "held" });
    expect(pick({ candidates, freeBytes: 22 * GB, floors, current: { index: 0, sinceMs: 0 }, nowMs: 4 * 60_000 })).toEqual({ entry: "qwen3.5-4b", reason: "fits" });
  });
});
