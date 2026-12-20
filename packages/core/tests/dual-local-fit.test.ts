import { describe, expect, it } from "vitest";
import {
  LIVE_RAM_HEADROOM_BYTES,
  LIVE_VRAM_HEADROOM_BYTES,
  MIN_RAM_RESERVE_BYTES,
  PAIRED_RUNTIME_OVERHEAD_RAM_BYTES,
  PAIRED_RUNTIME_OVERHEAD_VRAM_BYTES,
  RAM_RESERVE_FRACTION,
  VRAM_MARGIN_FLOOR_BYTES,
  VRAM_MARGIN_FRACTION,
  DEFAULT_MAX_VRAM_PERCENT,
  computeHostRamBudgetBytes,
  computeHostVramBudgetBytes,
  deviceModelCatalogSchema,
  evaluateHostLocalAllocation,
  evaluateRoleModelOptions,
  type DeviceLocalRuntimeProjection,
  type DeviceModelCatalog,
  type HermesModelReference,
  type LocalModelEnvelope,
} from "../src/harness-fleet/index.js";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const qwen4b: LocalModelEnvelope = {
  modelId: "qwen3.5:4b",
  label: "Qwen3.5 4B",
  parameterCount: 4_200_000_000,
  runtimeRevision: "b12600-29b52d398",
  servedContextTokens: 65_536,
  peakVramBytes: 4_682_940_416, // ~4.36 GiB
  peakRamBytes: 3_842_510_848,
  staged: true,
  policy: "auto",
};

const bonsai27b: LocalModelEnvelope = {
  modelId: "bonsai2.5:27b",
  label: "Bonsai 2.5 27B",
  parameterCount: 27_000_000_000,
  runtimeRevision: "b12220-41c86f7d6",
  servedContextTokens: 65_536,
  peakVramBytes: 9_927_917_568, // ~9.25 GiB
  peakRamBytes: 5_662_253_056,
  staged: true,
  policy: "manual",
};

const inkling2: LocalModelEnvelope = {
  modelId: "inkling-2-mini",
  label: "Inkling 2 Mini",
  parameterCount: 26_400_000_000,
  runtimeRevision: "b12676-6a74164b3",
  servedContextTokens: 65_536,
  peakVramBytes: 12_121_538_560, // ~11.29 GiB
  peakRamBytes: 8_347_496_448,
  staged: true,
  policy: "manual",
};

const huge32b: LocalModelEnvelope = {
  modelId: "huge-32b",
  label: "Huge 32B",
  parameterCount: 32_000_000_000,
  runtimeRevision: "b12600-29b52d398",
  servedContextTokens: 65_536,
  peakVramBytes: 18 * GIB,
  peakRamBytes: 6 * GIB,
  staged: true,
  policy: "manual",
};

const rtx4090Host: DeviceLocalRuntimeProjection = {
  supported: true,
  running: true,
  mode: "manual",
  autoStatus: "eligible",
  backend: "cuda",
  engineTag: "b12600",
  memoryKind: "dedicated",
  accelerator: "NVIDIA GeForce RTX 4090",
  totalRamBytes: 64 * GIB,
  availableRamBytes: 42 * GIB,
  reservedRamBytes: Math.floor(64 * GIB * RAM_RESERVE_FRACTION),
  totalVramBytes: 24 * GIB,
  availableVramBytes: Math.floor(22.8 * GIB),
  localModels: [qwen4b, bonsai27b, inkling2, huge32b],
};

function makeCatalog(deviceId: string, localRuntime: DeviceLocalRuntimeProjection): DeviceModelCatalog {
  return deviceModelCatalogSchema.parse({
    version: 1,
    deviceId,
    connections: [
      {
        connectionId: "llamacpp",
        provider: "llamacpp",
        name: "Hermes built-in",
        kind: "local",
        configured: true,
        models: (localRuntime.localModels ?? []).map((m) => ({
          model: m.modelId,
          ready: Boolean(m.staged && localRuntime.running),
          label: m.label,
        })),
      },
      {
        connectionId: "anthropic",
        provider: "anthropic",
        name: "Anthropic",
        kind: "cloud",
        configured: true,
        models: [{ model: "claude-sonnet-4-6", ready: true, label: "Claude Sonnet 4.6" }],
      },
    ],
    localRuntime,
  });
}

const localRef = (model: string): HermesModelReference => ({
  version: 1,
  provider: "llamacpp",
  connectionId: "llamacpp",
  model,
});

describe("dualLocalFit constants and budgets", () => {
  it("keeps the reserve and paired-runtime overhead constants", () => {
    expect(MIN_RAM_RESERVE_BYTES).toBe(4 * GIB);
    expect(RAM_RESERVE_FRACTION).toBe(0.30);
    expect(VRAM_MARGIN_FLOOR_BYTES).toBe(2 * GIB);
    expect(DEFAULT_MAX_VRAM_PERCENT).toBe(75);
    expect(VRAM_MARGIN_FRACTION).toBe(0.25);
    expect(LIVE_VRAM_HEADROOM_BYTES).toBe(1 * GIB);
    expect(LIVE_RAM_HEADROOM_BYTES).toBe(2 * GIB);
    expect(PAIRED_RUNTIME_OVERHEAD_VRAM_BYTES).toBe(256 * MIB);
    expect(PAIRED_RUNTIME_OVERHEAD_RAM_BYTES).toBe(512 * MIB);
  });

  it("computes dedicated VRAM and host RAM ceilings using both static reserves and live headroom", () => {
    // 24 GiB dedicated: default cap = 75% = 18 GiB, below the live 21.8 GiB ceiling.
    const vramBudget = computeHostVramBudgetBytes(rtx4090Host);
    expect(vramBudget).toBe(18 * GIB);
    // A higher cap still keeps the 2 GiB floor and the live headroom.
    expect(computeHostVramBudgetBytes({ ...rtx4090Host, maxVramPercent: 95 })).toBe(Math.floor(22.8 * GIB) - GIB);
    expect(computeHostVramBudgetBytes({ ...rtx4090Host, availableVramBytes: undefined, maxVramPercent: 95 })).toBe(22 * GIB);
    expect(computeHostVramBudgetBytes({ ...rtx4090Host, maxVramPercent: 50 })).toBe(12 * GIB);
    // Out-of-range caps fall back to the default; 100% is never allowed.
    expect(computeHostVramBudgetBytes({ ...rtx4090Host, maxVramPercent: 100 })).toBe(18 * GIB);

    // 64 GiB RAM: static ceiling = 64 - 19.2 = 44.8 GiB; live = 42 - 2 = 40 GiB
    const ramBudget = computeHostRamBudgetBytes(rtx4090Host);
    expect(ramBudget).toBe(40 * GIB);
  });
});

describe("evaluateHostLocalAllocation", () => {
  it("deduplicates shared models across multiple profiles in shared-router mode", () => {
    const result = evaluateHostLocalAllocation(rtx4090Host, [qwen4b, bonsai27b], {
      "assistant-companion": qwen4b.modelId,
      default: qwen4b.modelId,
      research: qwen4b.modelId,
      coding: qwen4b.modelId,
    });
    expect(result.fitsSimultaneously).toBe(true);
    expect(result.engineMode).toBe("shared-router");
    expect(result.distinctModels).toEqual([qwen4b.modelId]);
    expect(result.usedVramBytes).toBe(qwen4b.peakVramBytes);
    expect(result.usedRamBytes).toBe(qwen4b.peakRamBytes);
  });

  it("admits paired runtimes (upstream Qwen3.5 4B + PrismML Bonsai 27B) on RTX 4090 with paired overhead", () => {
    const result = evaluateHostLocalAllocation(rtx4090Host, [qwen4b, bonsai27b], {
      "assistant-companion": qwen4b.modelId,
      default: bonsai27b.modelId,
      research: bonsai27b.modelId,
      coding: bonsai27b.modelId,
    });
    expect(result.fitsSimultaneously).toBe(true);
    expect(result.engineMode).toBe("paired-runtime");
    expect(result.distinctModels).toEqual([qwen4b.modelId, bonsai27b.modelId]);
    expect(result.usedVramBytes).toBe(
      qwen4b.peakVramBytes! + bonsai27b.peakVramBytes! + PAIRED_RUNTIME_OVERHEAD_VRAM_BYTES,
    );
    expect(result.usedRamBytes).toBe(
      qwen4b.peakRamBytes! + bonsai27b.peakRamBytes! + PAIRED_RUNTIME_OVERHEAD_RAM_BYTES,
    );
    expect(result.reason).toContain("paired engines");
  });

  it("applies the host cap to unified memory without loosening the RAM reserve", () => {
    const mac: DeviceLocalRuntimeProjection = {
      supported: true, running: true, mode: "manual", autoStatus: "eligible", backend: "metal",
      memoryKind: "unified", totalRamBytes: 36 * GIB, reservedRamBytes: Math.floor(36 * GIB * 0.30),
    };
    // 70% (RAM reserve) is already below the 75% default.
    expect(computeHostRamBudgetBytes(mac)).toBe(36 * GIB - Math.floor(36 * GIB * 0.30));
    expect(computeHostRamBudgetBytes({ ...mac, maxVramPercent: 50 })).toBe(18 * GIB);
    expect(computeHostRamBudgetBytes({ ...mac, maxVramPercent: 95 })).toBe(36 * GIB - Math.floor(36 * GIB * 0.30));
    // Dedicated hosts keep their RAM budget whatever the GPU cap.
    expect(computeHostRamBudgetBytes({ ...rtx4090Host, maxVramPercent: 25 })).toBe(40 * GIB);
  });

  it("rejects simultaneous Bonsai 27B + Inkling 2 Mini + Qwen3.5 4B on RTX 4090 (exceeds the 18 GB VRAM budget)", () => {
    const result = evaluateHostLocalAllocation(rtx4090Host, [qwen4b, bonsai27b, inkling2], {
      "assistant-companion": qwen4b.modelId,
      default: bonsai27b.modelId,
      coding: inkling2.modelId,
    });
    expect(result.fitsSimultaneously).toBe(false);
    expect(result.engineMode).toBe("paired-runtime");
    expect(result.blockers).toContain("insufficient_vram");
    expect(result.reason).toMatch(/Needs \d+\.\d GB VRAM .* budget/);
  });

  it("handles unified memory hosts using shared RAM budget", () => {
    const unifiedHost: DeviceLocalRuntimeProjection = {
      supported: true,
      running: true,
      mode: "manual",
      autoStatus: "eligible",
      backend: "metal",
      memoryKind: "unified",
      accelerator: "Apple M3 Max",
      totalRamBytes: 36 * GIB,
      availableRamBytes: 24 * GIB,
      reservedRamBytes: Math.floor(36 * GIB * 0.30),
    };
    const m1: LocalModelEnvelope = {
      modelId: "qwen3.5:4b",
      runtimeRevision: "b12600-29b52d398",
      servedContextTokens: 65_536,
      peakRamBytes: 5 * GIB,
    };
    const m2: LocalModelEnvelope = {
      modelId: "bonsai2.5:27b",
      runtimeRevision: "b12220-41c86f7d6",
      servedContextTokens: 65_536,
      peakRamBytes: 18 * GIB,
    };
    // 24 - 2 = 22 GiB live RAM ceiling; 5 + 18 + 0.5 = 23.5 GiB -> must fail!
    const result = evaluateHostLocalAllocation(unifiedHost, [m1, m2], {
      "assistant-companion": m1.modelId,
      default: m2.modelId,
    });
    expect(result.fitsSimultaneously).toBe(false);
    expect(result.engineMode).toBe("paired-runtime");
    expect(result.blockers).toContain("insufficient_ram");
    expect(result.vramBudgetBytes).toBe(0);
  });

  it("never shows an over-budget need equal to its budget", () => {
    const host: DeviceLocalRuntimeProjection = {
      supported: true, running: true, mode: "manual", autoStatus: "eligible", backend: "metal",
      memoryKind: "unified", totalRamBytes: 10 * GIB, reservedRamBytes: Math.round(4.4 * GIB),
    };
    const model: LocalModelEnvelope = { modelId: "qwen3.5:4b", runtimeRevision: "b12600-29b52d398", servedContextTokens: 65_536, peakRamBytes: Math.round(5.63 * GIB) };
    const result = evaluateHostLocalAllocation(host, [model], { "assistant-companion": model.modelId });
    expect(result.fitsSimultaneously).toBe(false);
    expect(result.reason).toContain("Needs 5.7 GB RAM (5.6 GB budget)");
  });

  it("fails closed when a model envelope is unknown or context < 64K", () => {
    const unknown = evaluateHostLocalAllocation(rtx4090Host, [qwen4b], {
      "assistant-companion": "mystery-model",
    });
    expect(unknown.fitsSimultaneously).toBe(false);
    expect(unknown.blockers).toContain("unknown_local_model_envelope");

    const shortCtx: LocalModelEnvelope = { ...qwen4b, modelId: "short-ctx", servedContextTokens: 32_768 };
    const ctxFail = evaluateHostLocalAllocation(rtx4090Host, [shortCtx], {
      "assistant-companion": "short-ctx",
    });
    expect(ctxFail.fitsSimultaneously).toBe(false);
    expect(ctxFail.blockers).toContain("insufficient_context");
  });
});

describe("evaluateRoleModelOptions", () => {
  it("disables local models that overflow combined VRAM alongside Teto while keeping fitting local and cloud options selectable", () => {
    const catalog = makeCatalog("win-4090", rtx4090Host);
    const options = evaluateRoleModelOptions(
      "default",
      { deviceId: "win-4090", displayName: "RTX 4090 Desktop", status: "online" },
      catalog,
      {
        "assistant-companion": { deviceId: "win-4090", model: localRef("qwen3.5:4b"), profileLabel: "Teto" },
        default: { deviceId: "win-4090", model: localRef("bonsai2.5:27b"), profileLabel: "General" },
      },
    );

    const qwenOpt = options.find((o) => o.reference.model === "qwen3.5:4b")!;
    const bonsaiOpt = options.find((o) => o.reference.model === "bonsai2.5:27b")!;
    const hugeOpt = options.find((o) => o.reference.model === "huge-32b")!;
    const cloudOpt = options.find((o) => o.reference.model === "claude-sonnet-4-6")!;

    expect(qwenOpt.selectable).toBe(true);
    expect(qwenOpt.engineMode).toBe("shared-router");
    expect(qwenOpt.fitBadge).toContain("Shared");

    expect(bonsaiOpt.selectable).toBe(true);
    expect(bonsaiOpt.engineMode).toBe("paired-runtime");
    expect(bonsaiOpt.fitBadge).toContain("Paired engines");

    expect(hugeOpt.selectable).toBe(false);
    expect(hugeOpt.disabledReason).toContain("with Teto");
    expect(hugeOpt.disabledReason).toContain("pick a smaller model or another host");

    expect(cloudOpt.selectable).toBe(true);
    expect(cloudOpt.kind).toBe("cloud");
  });

  it("ignores profiles assigned to a different host when computing fit on targetHost", () => {
    const catalog = makeCatalog("win-4090", rtx4090Host);
    const options = evaluateRoleModelOptions(
      "default",
      { deviceId: "win-4090", displayName: "RTX 4090 Desktop", status: "online" },
      catalog,
      {
        // Teto runs on mac-studio, so win-4090 has its full 18 GB budget free for huge-32b (18 GB).
        "assistant-companion": { deviceId: "mac-studio", model: localRef("qwen3.5:4b"), profileLabel: "Teto" },
      },
    );
    const hugeOpt = options.find((o) => o.reference.model === "huge-32b")!;
    expect(hugeOpt.selectable).toBe(true);
    expect(hugeOpt.engineMode).toBe("shared-router");
  });
});
