import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_DYNAMIC_FLOORS, type ModelConfig, type WhenShort } from "@assistant/core/conversation";
import type { HermesLocalRuntimeStatusResult } from "@assistant/adapters/browser";
import { applyModelRoute, resolveModelRoute } from "../src/settings/applyModelRoute.js";
import { resolveLocalModel, type DeviceView } from "../src/settings/deviceSettingsSnapshot.js";
import { curatedChatEntries, localRouteMemory } from "../src/settings/routeMemory.js";
import { observeTurn, resetRouteStateForTests } from "../src/settings/routeState.js";

const GB = 1024 ** 3;
const MIN = 60_000;
const QWEN4 = "Qwen4-35B-A3B-UD-IQ4_XS";
const DENSE = "Qwen3.8-27B-UD-Q4_K_M";
const SMALL = "Qwen3.5-4B-Q4_K_M";
const view: DeviceView = {
  engines: [{ kind: "llamacpp", name: "llama.cpp", endpoint: "", models: [SMALL, DENSE, QWEN4] }],
  installedModels: [SMALL, DENSE, QWEN4],
  hardware: { ramBytes: 64 * GB, vramBytes: 24 * GB, gpu: "RTX 4090", memoryKind: "dedicated" },
  voiceModel: "pocket",
  maxVramPercent: 75,
};
/** Hermes' runtime status: free GPU memory, and the loaded models with the window each was granted. */
const runtime = (freeGb: number, loaded: Record<string, number> = {}): HermesLocalRuntimeStatusResult => ({
  status: "ok",
  models: [
    // Qwen4's files are 29.8 GiB, more than the GPU; its preset keeps the experts and Engram table in RAM.
    { modelId: QWEN4, sizeBytes: (19.11 + 10.73) * GB },
    { modelId: DENSE, sizeBytes: 16.5 * GB },
    { modelId: SMALL, sizeBytes: 3 * GB },
  ].map(row => ({
    ...row, loaded: row.modelId in loaded,
    ...(loaded[row.modelId] ? { placement: { grantedContextTokens: loaded[row.modelId]!, spilled: row.modelId === QWEN4 } } : {}),
  })),
  localModels: [{ modelId: QWEN4, peakVramBytes: 22 * GB, servedContextTokens: 128 * 1024 }],
  host: {
    os: "windows", arch: "x86_64", memoryKind: "dedicated", totalRamBytes: 64 * GB, availableRamBytes: 32 * GB,
    reservedRamBytes: 0, totalVramBytes: 24 * GB, availableVramBytes: freeGb * GB, accelerator: "RTX 4090", driver: null,
  },
});
const K128 = 128 * 1024;
const local = (model: string, whenShort?: WhenShort) => ({ kind: "local" as const, deviceId: "pc", engine: "llamacpp", model, ...(whenShort ? { whenShort } : {}) });

afterEach(() => resetRouteStateForTests());

function routeWith(config: ModelConfig) {
  const configure = vi.fn(async () => undefined);
  const route = async (nowMs: number, status: HermesLocalRuntimeStatusResult) => {
    await applyModelRoute({
      store: { profileTemplates: async () => [], modelConfigs: async () => [{ kind: "model_config_put", ...config }] },
      conversationId: "assistant-companion",
      resolveLocal: entry => resolveLocalModel(view, entry.engine, entry.model),
      memory: localRouteMemory({ deviceId: "pc", view, runtime: status }),
      nowMs,
      configure,
    });
    return (configure.mock.calls.at(-1) as unknown as [string, { model: string }])[1].model;
  };
  return route;
}

it("keeps Qwen4 loaded on about 4 GB of a 24 GB GPU although its files are larger than the GPU", async () => {
  for (const config of [
    { configId: "default", name: "Default", entries: [local(QWEN4), local(DENSE), local(SMALL)] },
    { configId: "default", name: "Default", entries: [], dynamic: DEFAULT_DYNAMIC_FLOORS },
  ]) {
    resetRouteStateForTests();
    const route = routeWith(config);
    // Hermes has not loaded Qwen4 yet when the app starts.
    expect(await route(0, runtime(24))).toBe(QWEN4);
    // The idle re-pick runs every minute. Loaded, Qwen4 holds about 4 GB and
    // 20 GB stay free; Hermes unloads and reloads it between some readings.
    for (let minute = 1; minute <= 10; minute += 1) {
      const status = minute % 3 === 0 ? runtime(24) : runtime(20, { [QWEN4]: K128 });
      expect(await route(minute * MIN, status)).toBe(QWEN4);
    }
    observeTurn("assistant-companion", { tokensPerSecond: 105, durationMs: 4_000, decodeDurationMs: 3_800 });
    expect(await route(11 * MIN, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  }
});

it("keeps a loaded model when Hermes left less than the headroom free at load", async () => {
  const route = routeWith({ configId: "default", name: "Default", entries: [local(DENSE), local(SMALL)] });
  expect(await route(0, runtime(0.6, { [DENSE]: K128 }))).toBe(DENSE);
  expect(await route(5 * MIN, runtime(0.5, { [DENSE]: K128 }))).toBe(DENSE);
});

it("yields a skip entry when another app takes the GPU after load, and keeps a slow entry", async () => {
  const skip = routeWith({ configId: "default", name: "Default", entries: [local(QWEN4), local(SMALL)] });
  expect(await skip(0, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  expect(await skip(MIN, runtime(0.4, { [QWEN4]: K128 }))).toBe(SMALL);

  resetRouteStateForTests();
  const slow = routeWith({ configId: "default", name: "Default", entries: [local(QWEN4, "slow"), local(SMALL)] });
  expect(await slow(0, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  expect(await slow(MIN, runtime(0.4, { [QWEN4]: K128 }))).toBe(QWEN4);
});

it("switches back up only once free memory covers the footprint it measured, after the dwell", async () => {
  const route = routeWith({ configId: "default", name: "Default", entries: [local(QWEN4), local(SMALL)] });
  expect(await route(0, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  // A game takes the GPU: Qwen4 yields at the next idle point.
  expect(await route(MIN, runtime(0.4, { [QWEN4]: K128 }))).toBe(SMALL);
  // Hermes unloads Qwen4 (4 GB come back), then loads the small model (3 GB).
  expect(await route(1.5 * MIN, runtime(4.4))).toBe(SMALL);
  expect(await route(2 * MIN, runtime(1.4, { [SMALL]: K128 }))).toBe(SMALL);
  // The game still holds its memory: 3 GB free is short of Qwen4's 4 GB plus headroom.
  expect(await route(5 * MIN, runtime(3, { [SMALL]: K128 }))).toBe(SMALL);
  expect(await route(8 * MIN, runtime(3, { [SMALL]: K128 }))).toBe(SMALL);
  // The game quits.
  expect(await route(9 * MIN, runtime(20, { [SMALL]: K128 }))).toBe(QWEN4);
});

it("gives a model with no measured footprint one try", async () => {
  const route = routeWith({ configId: "default", name: "Default", entries: [local(QWEN4), local(SMALL)] });
  expect(await route(0, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  expect(await route(MIN, runtime(0.4, { [QWEN4]: K128 }))).toBe(SMALL);
  // Hermes swaps the models between two readings, so neither footprint is seen.
  expect(await route(2 * MIN, runtime(0.4, { [SMALL]: K128 }))).toBe(SMALL);
  expect(await route(5 * MIN, runtime(20, { [SMALL]: K128 }))).toBe(QWEN4);
  expect(await route(6 * MIN, runtime(15, { [QWEN4]: K128 }))).toBe(QWEN4);
  // The game comes back, and Hermes swaps the models again between readings.
  expect(await route(7 * MIN, runtime(0.4, { [QWEN4]: K128 }))).toBe(SMALL);
  expect(await route(8 * MIN, runtime(0.4, { [SMALL]: K128 }))).toBe(SMALL);
  // Qwen4 had its try and nothing measured it: it waits, even with room.
  expect(await route(20 * MIN, runtime(20, { [SMALL]: K128 }))).toBe(SMALL);
});

it("dynamic mode leaves a loaded model whose granted window or speed misses the floors once it settles", async () => {
  const route = routeWith({ configId: "default", name: "Default", entries: [], dynamic: DEFAULT_DYNAMIC_FLOORS });
  expect(await route(0, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  // Hermes reloads Qwen4 with a 64K window, under the 128K floor.
  expect(await route(MIN, runtime(20, { [QWEN4]: 64 * 1024 }))).toBe(QWEN4);
  expect(await route(4 * MIN, runtime(20, { [QWEN4]: 64 * 1024 }))).toBe(DENSE);

  resetRouteStateForTests();
  const speed = routeWith({ configId: "default", name: "Default", entries: [], dynamic: DEFAULT_DYNAMIC_FLOORS });
  expect(await speed(0, runtime(20, { [QWEN4]: K128 }))).toBe(QWEN4);
  // Replies under contention ran at 12 tokens/s, under the 30 tokens/s floor.
  observeTurn("assistant-companion", { tokensPerSecond: 12, durationMs: 9_000, decodeDurationMs: 8_000 });
  expect(await speed(4 * MIN, runtime(20, { [QWEN4]: K128 }))).toBe(DENSE);
});

it("a readiness check finds the same Dynamic route a message would use, without memory facts", async () => {
  const store = { profileTemplates: async () => [], modelConfigs: async () => [{ kind: "model_config_put" as const,
    configId: "default", name: "Default", entries: [], dynamic: DEFAULT_DYNAMIC_FLOORS }] };
  const route = await resolveModelRoute({ store, conversationId: "assistant-companion",
    resolveLocal: entry => resolveLocalModel(view, entry.engine, entry.model),
    dynamicEntries: () => curatedChatEntries("pc", view) });
  expect(route?.source).toMatchObject({ kind: "local", deviceId: "pc", engine: "llamacpp" });
});
