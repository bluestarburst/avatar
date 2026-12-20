import { describe, expect, it } from "vitest";
import { deviceMemoryBudget, type HostMemoryFacts, type LocalModelEnvelope } from "../src/harness-fleet/index.js";

const GIB = 1024 ** 3;

const host: HostMemoryFacts = {
  supported: true,
  memoryKind: "dedicated",
  totalRamBytes: 64 * GIB,
  availableRamBytes: 40 * GIB,
  totalVramBytes: 8 * GIB,
  availableVramBytes: 7 * GIB,
};

const small: LocalModelEnvelope = {
  modelId: "small",
  peakVramBytes: 2 * GIB,
  peakRamBytes: GIB,
  servedContextTokens: 65_536,
  runtimeRevision: "same",
};
const large: LocalModelEnvelope = {
  modelId: "large",
  peakVramBytes: 4 * GIB,
  peakRamBytes: 2 * GIB,
  servedContextTokens: 65_536,
  runtimeRevision: "same",
};
const other: LocalModelEnvelope = { ...large, modelId: "other" };

const configs = [{
  configId: "default",
  entries: [
    { kind: "local" as const, deviceId: "pc", engine: "ollama", model: "small" },
    { kind: "local" as const, deviceId: "pc", engine: "ollama", model: "large" },
  ],
}];

describe("deviceMemoryBudget", () => {
  it("counts only the largest model inside one profile, and sums profiles that can spawn together", () => {
    const one = deviceMemoryBudget({
      deviceId: "pc", host, envelopes: [small, large], configs,
      profiles: [{ profileId: "assistant", spawnDeviceIds: ["pc"], configId: "default" }],
    });
    expect(one.overflow).toBe(false);
    expect(one.usedBytes).toBe(large.peakVramBytes);

    const both = deviceMemoryBudget({
      deviceId: "pc", host, envelopes: [small, large],
      configs: [
        { configId: "default", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "small" }] },
        { configId: "big", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "large" }] },
      ],
      profiles: [
        { profileId: "assistant", spawnDeviceIds: ["pc"], configId: "default" },
        { profileId: "research", spawnDeviceIds: [], configId: "big" },
      ],
    });
    expect(both.usedBytes).toBe(small.peakVramBytes! + large.peakVramBytes!);
    expect(both.overflow).toBe(false);
  });

  it("blocks an assignment that does not fit and ignores a profile that cannot spawn here", () => {
    const plan = deviceMemoryBudget({
      deviceId: "pc", host, envelopes: [small, large, other],
      configs: [
        { configId: "default", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "large" }] },
        { configId: "big", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "other" }] },
        { configId: "away", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "small" }] },
        { configId: "unmeasured", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "unmeasured" }] },
      ],
      profiles: [
        { profileId: "assistant", spawnDeviceIds: ["pc"], configId: "default" },
        { profileId: "research", spawnDeviceIds: ["pc"], configId: "big" },
        { profileId: "laptop-only", spawnDeviceIds: ["laptop"], configId: "away" },
        { profileId: "unmeasured", spawnDeviceIds: ["pc"], configId: "unmeasured" },
      ],
    });
    expect(plan.overflow).toBe(true);
    expect(plan.missingMeasurements).toBe(true);
    expect(plan.usedBytes).toBe(large.peakVramBytes! + other.peakVramBytes!);
    expect(plan.suggestion).toContain("pick a smaller model or another host");
  });

  it("counts a capped profile at its own GPU cap and moves the rest to system RAM", () => {
    const configs = [
      { configId: "default", entries: [{ kind: "local" as const, deviceId: "pc", engine: "ollama", model: "large" }] },
      { configId: "big", entries: [{ kind: "local" as const, deviceId: "pc", engine: "ollama", model: "other" }] },
    ];
    const profiles = [
      { profileId: "assistant", spawnDeviceIds: ["pc"], configId: "default" },
      { profileId: "research", spawnDeviceIds: ["pc"], configId: "big" },
    ];
    // Two 4 GiB models overflow the 6 GiB budget (75% of 8 GiB).
    expect(deviceMemoryBudget({ deviceId: "pc", host, envelopes: [large, other], configs, profiles }).overflow).toBe(true);

    const plan = deviceMemoryBudget({
      deviceId: "pc", host, envelopes: [large, other], configs,
      profiles: [profiles[0]!, { ...profiles[1]!, maxVramBytes: 2 * GIB }],
    });
    expect(plan.overflow).toBe(false);
    expect(plan.usedBytes).toBe(large.peakVramBytes! + 2 * GIB);
    expect(plan.budgetBytes).toBe(6 * GIB);
    expect(plan.offloaded).toEqual([{ profileId: "research", needBytes: 4 * GIB, capBytes: 2 * GIB }]);
    expect(plan.reason).toContain("extra layers run from system RAM");

    // A cap above the model's size changes nothing.
    const roomy = deviceMemoryBudget({
      deviceId: "pc", host, envelopes: [small], configs: [{ configId: "default", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "small" }] }],
      profiles: [{ ...profiles[0]!, maxVramBytes: 8 * GIB }],
    });
    expect(roomy.offloaded).toBeUndefined();
    expect(roomy.usedBytes).toBe(small.peakVramBytes);
  });

  it("uses the host's own GPU cap", () => {
    const plan = deviceMemoryBudget({
      deviceId: "pc", host: { ...host, maxVramPercent: 50 }, envelopes: [large], configs,
      profiles: [{ profileId: "assistant", spawnDeviceIds: ["pc"], configId: "default" }],
    });
    expect(plan.budgetBytes).toBe(4 * GIB);
    expect(plan.overflow).toBe(false);
  });
});
