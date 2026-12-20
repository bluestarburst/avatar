import { describe, expect, it } from "vitest";
import {
  BASELINE_DESKTOP_MODELS,
  DEFAULT_DYNAMIC_FLOORS,
  MIN_ROUTE_DWELL_MS,
  SIMULATED_DESKTOP_HOSTS,
  bestOfRecentSpeeds,
  chooseRoute,
  compactionIsChurning,
  expectedBaselineFor,
  installedBaselines,
  turnSpeedIsStalled,
  type BaselineModel,
  type RouteCandidate,
  type SimulatedHost,
} from "../src/conversation/workspaceClient.js";

const GB = 1024 ** 3;

function candidatesFor(host: SimulatedHost, freeBytes = host.freeBytes): {
  candidates: RouteCandidate<BaselineModel>[];
  freeBytes: number;
} {
  return {
    freeBytes,
    candidates: installedBaselines(host).map(model => ({
      entry: model,
      needBytes: model.needBytes,
      performance: model.performance,
    })),
  };
}

function pick(host: SimulatedHost, freeBytes = host.freeBytes, current?: { index: number; sinceMs: number }, nowMs = 0) {
  const { candidates, freeBytes: free } = candidatesFor(host, freeBytes);
  const decision = chooseRoute({ candidates, freeBytes: free, floors: DEFAULT_DYNAMIC_FLOORS, current, nowMs });
  return decision && { id: candidates[decision.index]!.entry.id, reason: decision.reason, index: decision.index };
}

describe("dynamic LLM recovery E2E (simulated hosts)", () => {
  it("publishes a Qwen-only baseline repertoire covering every simulated host class", () => {
    for (const host of SIMULATED_DESKTOP_HOSTS) {
      expect(installedBaselines(host).length).toBeGreaterThan(0);
      expect(expectedBaselineFor(host, "agent-chat").hosts).toContain(host.class);
      expect(installedBaselines(host).every(model => /qwen/i.test(model.id))).toBe(true);
    }
    expect(BASELINE_DESKTOP_MODELS.every(model => /qwen/i.test(model.id))).toBe(true);
    expect(BASELINE_DESKTOP_MODELS.some(model => model.engine === "llamacpp")).toBe(true);
    expect(BASELINE_DESKTOP_MODELS.some(model => model.engine === "ollama")).toBe(true);
  });

  it("picks the optimal warm model for agent chat on each host", () => {
    for (const host of SIMULATED_DESKTOP_HOSTS) {
      const expected = expectedBaselineFor(host, "agent-chat");
      expect(pick(host)).toEqual({ id: expected.id, reason: expect.stringMatching(/fits|floor/), index: expect.any(Number) });
      const decision = pick(host)!;
      expect(decision.id).toBe(expected.id);
    }
  });

  it("on an RTX 4090 keeps Qwen4, then switches down when another app takes the GPU", () => {
    const host = SIMULATED_DESKTOP_HOSTS.find(row => row.class === "nvidia-24gb")!;
    expect(pick(host)?.id).toBe("qwen4-35b-a3b-udiq4");
    // Game takes most of the card: only the 4B Ollama model still fits.
    const down = pick(host, 3.8 * GB, { index: 0, sinceMs: 0 }, 1_000);
    // 4B fits memory but only grants 64K, under the 128K Dynamic floor.
    expect(down).toEqual({ id: "qwen3.5-4b", reason: "floor", index: expect.any(Number) });
  });

  it("does not flap back up until dwell and headroom are satisfied", () => {
    const host = SIMULATED_DESKTOP_HOSTS.find(row => row.class === "nvidia-24gb")!;
    const { candidates } = candidatesFor(host);
    const smallIndex = candidates.findIndex(row => row.entry.id === "qwen3.5-4b");
    const onSmall = { index: smallIndex, sinceMs: 0 };
    expect(pick(host, 18 * GB, onSmall, 60_000)?.reason).toBe("held");
    expect(pick(host, 18 * GB, onSmall, MIN_ROUTE_DWELL_MS + 1)?.id).toBe("qwen4-35b-a3b-udiq4");
  });

  it("switches away from a model that keeps missing TTFT / tok/s floors after it settles", () => {
    const host = SIMULATED_DESKTOP_HOSTS.find(row => row.class === "nvidia-24gb")!;
    const { candidates, freeBytes } = candidatesFor(host);
    const stalled = candidates.map((row, index) => index === 0
      ? { ...row, performance: { ...row.performance!, tokensPerSecond: 12, firstTokenMs: 5_000 } }
      : row);
    const held = chooseRoute({
      candidates: stalled, freeBytes, floors: DEFAULT_DYNAMIC_FLOORS,
      current: { index: 0, sinceMs: 0 }, nowMs: 60_000,
    });
    expect(stalled[held!.index]!.entry.id).toBe("qwen4-35b-a3b-udiq4");
    expect(held!.reason).toBe("held");
    const recovered = chooseRoute({
      candidates: stalled, freeBytes, floors: DEFAULT_DYNAMIC_FLOORS,
      current: { index: 0, sinceMs: 0 }, nowMs: MIN_ROUTE_DWELL_MS + 1,
    });
    expect(stalled[recovered!.index]!.entry.id).not.toBe("qwen4-35b-a3b-udiq4");
  });

  it("treats rising compression depth as compaction churn, not a single recovery", () => {
    const now = 1_000_000;
    expect(compactionIsChurning([
      { atMs: now - 8 * 60_000, depth: 1 },
      { atMs: now - 5 * 60_000, depth: 2 },
      { atMs: now - 1 * 60_000, depth: 3 },
    ], now)).toBe(true);
    expect(compactionIsChurning([
      { atMs: now - 8 * 60_000, depth: 1 },
      { atMs: now - 1 * 60_000, depth: 1 },
    ], now)).toBe(false);
  });

  it("detects TTFT / tok/s stalls and keeps the best of recent Hermes-like samples", () => {
    expect(turnSpeedIsStalled([
      { firstTokenMs: 3_000, tokensPerSecond: 10 },
      { firstTokenMs: 4_000, tokensPerSecond: 8 },
      { firstTokenMs: 5_000, tokensPerSecond: 5 },
    ])).toBe(true);
    expect(turnSpeedIsStalled([
      { firstTokenMs: 3_000, tokensPerSecond: 10 },
      { firstTokenMs: 400, tokensPerSecond: 80 },
      { firstTokenMs: 5_000, tokensPerSecond: 5 },
    ])).toBe(false);
    expect(bestOfRecentSpeeds([
      { firstTokenMs: 900, tokensPerSecond: 40 },
      { firstTokenMs: 2_500, tokensPerSecond: 12 },
      { firstTokenMs: 350, tokensPerSecond: 95 },
    ])).toEqual({ firstTokenMs: 350, tokensPerSecond: 95 });
  });

  it("on a contended laptop prefers qwen3.5:4b and never recommends Qwen4", () => {
    const host = SIMULATED_DESKTOP_HOSTS.find(row => row.class === "constrained-8-12gb")!;
    expect(expectedBaselineFor(host, "vram-contended").id).toBe("qwen3.5-4b");
    expect(pick(host, 4 * GB)?.id).toBe("qwen3.5-4b");
    expect(installedBaselines(host).some(model => model.id.startsWith("qwen4"))).toBe(false);
  });
});
