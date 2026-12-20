import { describe, expect, it } from "vitest";
import {
  CURATED_MODEL_FAMILIES,
  applyLocalModelDefaultOverride,
  avatarLlamaEngineSnapshot,
  avatarServeFromDefault,
  compareEngineVersions,
  curateEngineSnapshot,
  describeLocalModelDefault,
  describeQwenAutoSetup,
  loadOptionsFromRecommendation,
  parseEngineSnapshot,
  planQwenAutoSetup,
  recommendLocalModel,
  recommendedAvatarLlamaModel,
  recommendedLlamacppModel,
  resolveLocalModelDefault,
  strataEngineSnapshot,
  type EngineSnapshot,
  type EngineSnapshotInput,
} from "../src/harness-fleet/index.js";

const GB = 1e9;
const GIB = 1024 ** 3;

describe("recommendLocalModel", () => {
  it.each([
    [{ memoryKind: "unified", totalMemoryBytes: 8 * GIB }, "qwen3.5-4b", "Q4_K_M", 131072],
    [{ memoryKind: "unified", totalMemoryBytes: 16 * GIB }, "qwen3.5-4b", "Q4_K_M", 131072],
    [{ memoryKind: "dedicated", gpuMemoryBytes: 12 * GIB, totalMemoryBytes: 32 * GIB }, "qwen3.5-4b", "Q4_K_M", 131072],
    [{ memoryKind: "dedicated", gpuMemoryBytes: 16 * GIB, totalMemoryBytes: 32 * GIB }, "qwen3.8-27b", "UD-Q4_K_M", 131072],
    // An RTX 4090 reports a little under 24 GiB.
    [{ memoryKind: "dedicated", gpuMemoryBytes: 25_756_696_576, totalMemoryBytes: 64 * GIB }, "qwen4-35b-a3b", "UD-IQ4_XS", 131072],
    [{ memoryKind: "unified", totalMemoryBytes: 36 * GIB }, "qwen4-35b-a3b", "UD-IQ4_XS", 131072],
    [{ memoryKind: "unified", totalMemoryBytes: 64 * GIB }, "qwen4-35b-a3b", "UD-Q4_K_XL", 262144],
    [{ memoryKind: "dedicated", gpuMemoryBytes: 48 * GIB, totalMemoryBytes: 128 * GIB }, "qwen4-35b-a3b", "UD-Q4_K_XL", 262144],
  ] as const)("picks the tier default for %o", (hardware, familyId, quantization, contextTokens) => {
    const pick = recommendLocalModel(hardware);
    expect(pick).toMatchObject({ familyId, quantization, contextTokens, kvCacheType: "q8_0", flashAttention: true });
  });

  it("keeps Qwen4's engram on the CPU with a two-token MTP draft and expert offload on a 24 GB GPU", () => {
    const pick = recommendLocalModel({ memoryKind: "dedicated", gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB })!;
    expect(pick).toMatchObject({ tierLabel: "24 GB GPU", draft: { tokens: 2, mode: "auto" }, moeOffloadBeforeSmallerQuant: true });
    expect(pick.cpuTensors).toEqual(["per_layer_token_embd"]);
    expect(describeLocalModelDefault(pick)).toBe("UD-IQ4_XS · 128K · q8_0 KV · MTP draft 2 (Auto) · engram on CPU");
    expect(recommendedLlamacppModel(pick)).toBe("Qwen4-35B-A3B-UD-IQ4_XS");
    expect(loadOptionsFromRecommendation(pick)).toEqual({
      contextTokens: 131072,
      kvCacheType: "q8_0",
      flashAttention: true,
      draftMode: "auto",
      draftTokens: 2,
      cpuTensors: ["per_layer_token_embd"],
    });
  });

  it("recommends nothing below 8 GB", () => {
    expect(recommendLocalModel({ memoryKind: "unified", totalMemoryBytes: 4 * GIB })).toBeUndefined();
  });

  it("keeps an explicit hardware-tier override over the stock recommendation", () => {
    const hardware = { memoryKind: "dedicated" as const, gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB };
    const stock = recommendLocalModel(hardware)!;
    const resolved = resolveLocalModelDefault(hardware, {
      contextTokens: 65_536, kvCacheType: "q4_0", draftMode: "off",
    })!;
    expect(resolved).toMatchObject({
      tier: stock.tier, familyId: stock.familyId, quantization: stock.quantization,
      contextTokens: 65_536, kvCacheType: "q4_0",
    });
    expect(resolved.draft).toBeUndefined();
    expect(applyLocalModelDefaultOverride(stock, null)).toEqual(stock);
    expect(recommendedAvatarLlamaModel(stock)).toBe("Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS");
  });

  it("overlays a hardware-tier default onto an Avatar llama.cpp serve request", () => {
    const serve = CURATED_MODEL_FAMILIES.find((family) => family.familyId === "qwen4-35b-a3b")!
      .variants.find((variant) => variant.engine === "avatar-llama")!.serve!;
    const recommendation = recommendLocalModel({
      memoryKind: "dedicated", gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB,
    })!;
    expect(avatarServeFromDefault(serve, recommendation)).toMatchObject({
      file: serve.file, window: 131_072, kv: "q8_0", spec: "mtp", draftMax: 2, lazy: true,
    });
    const tight = applyLocalModelDefaultOverride(recommendation, {
      contextTokens: 65_536, draftMode: "off", kvCacheType: "q4_0",
    });
    expect(avatarServeFromDefault(serve, tight)).toMatchObject({
      file: serve.file, window: 65_536, kv: "q4_0", lazy: true,
    });
    expect(avatarServeFromDefault(serve, tight).spec).toBeUndefined();
    expect(avatarServeFromDefault(serve, tight).draftMax).toBeUndefined();
  });
});

describe("planQwenAutoSetup", () => {
  it("stages Qwen4 plus smaller Qwen backups on a 24 GB GPU", () => {
    const plan = planQwenAutoSetup({ memoryKind: "dedicated", gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB }, { avatarLlama: true })!;
    expect(describeQwenAutoSetup(plan)).toBe("Qwen4 35B-A3B + 2 backups");
    expect(plan.steps.map((step) => [step.role, step.familyId, step.engine])).toEqual([
      ["primary", "qwen4-35b-a3b", "avatar-llama"],
      ["backup", "qwen3.8-27b", "avatar-llama"],
      ["backup", "qwen3.5-4b", "avatar-llama"],
    ]);
    expect(plan.steps.every((step) => step.familyId.startsWith("qwen"))).toBe(true);
    // Hardware-tier context overlays the Avatar catalog window at serve time.
    expect(plan.steps[0]).toMatchObject({ model: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS", contextTokens: 131072 });
  });

  it("uses Avatar llama.cpp for every step on this computer, and Hermes built-in on another computer", () => {
    const unified = planQwenAutoSetup({ memoryKind: "unified", totalMemoryBytes: 36 * GIB }, { avatarLlama: true })!;
    expect(unified.steps.map((step) => [step.role, step.engine])).toEqual([
      ["primary", "avatar-llama"],
      ["backup", "avatar-llama"],
      ["backup", "avatar-llama"],
    ]);
    expect(unified.steps[0]).toMatchObject({ familyId: "qwen4-35b-a3b", contextTokens: 131072 });
    const remote = planQwenAutoSetup({ memoryKind: "dedicated", gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB })!;
    expect(remote.steps[0]).toMatchObject({ familyId: "qwen4-35b-a3b", engine: "llamacpp" });
  });

  it("uses Qwen3.8 as the primary on a 16 GB GPU with a 4B backup", () => {
    const plan = planQwenAutoSetup({ memoryKind: "dedicated", gpuMemoryBytes: 16 * GIB, totalMemoryBytes: 32 * GIB })!;
    expect(plan.steps.map((step) => step.familyId)).toEqual(["qwen3.8-27b", "qwen3.5-4b"]);
  });

  it("keeps a single Qwen3.5 4B step on constrained memory", () => {
    const plan = planQwenAutoSetup({ memoryKind: "unified", totalMemoryBytes: 12 * GIB })!;
    expect(describeQwenAutoSetup(plan)).toBe("Qwen3.5 4B");
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]).toMatchObject({ role: "primary", familyId: "qwen3.5-4b" });
  });

  it("never auto-plans non-Qwen families", () => {
    for (const hardware of [
      { memoryKind: "dedicated" as const, gpuMemoryBytes: 12 * GIB, totalMemoryBytes: 32 * GIB },
      { memoryKind: "dedicated" as const, gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB },
      { memoryKind: "unified" as const, totalMemoryBytes: 64 * GIB },
    ]) {
      const plan = planQwenAutoSetup(hardware)!;
      expect(plan.steps.every((step) => /qwen/i.test(step.familyId))).toBe(true);
      expect(plan.steps.some((step) => step.familyId.includes("bonsai") || step.familyId.includes("inkling") || step.familyId.includes("gemma"))).toBe(false);
    }
  });
});

const snapshot = (input: Partial<EngineSnapshotInput> & Pick<EngineSnapshotInput, "engineId" | "families">): EngineSnapshot =>
  parseEngineSnapshot({ version: 1, connectionId: input.engineId, label: input.engineId, state: "ready", ...input })!;

describe("compareEngineVersions", () => {
  it("orders dotted versions and llama.cpp builds numerically", () => {
    expect(compareEngineVersions("0.40.2", "0.40.19")).toBeLessThan(0);
    expect(compareEngineVersions("0.40.19", "0.40.19")).toBe(0);
    expect(compareEngineVersions("b11556", "b9999")).toBeGreaterThan(0);
  });
});

describe("curateEngineSnapshot", () => {
  it("puts curated llama.cpp families first and folds in Hermes' catalog rows and browsed files", () => {
    const curated = curateEngineSnapshot(snapshot({
      engineId: "llamacpp",
      engineVersion: "b13000",
      families: [
        { familyId: "qwen3.8-27b", label: "Qwen3.8 27B", variants: [{ variantId: "Qwen3.8-27B-UD-Q4_K_M", model: "Qwen3.8-27B-UD-Q4_K_M", status: "installed", contextTokens: 98304, maxContextTokens: 262144 }] },
        { familyId: "deepseek-v4-flash", label: "DeepSeek V4 Flash", variants: [{ variantId: "deepseek-v4-flash", model: "deepseek-v4-flash", status: "too-big" }] },
        { familyId: "Qwen3.5-4B-Q4_K_M", label: "Qwen3.5-4B-Q4_K_M", variants: [{ variantId: "Qwen3.5-4B-Q4_K_M", model: "Qwen3.5-4B-Q4_K_M", status: "installed", installedBytes: 2 * GB }] },
      ],
    }));
    const ids = curated.families.map((family) => family.familyId);
    expect(ids.at(-1)).toBe("deepseek-v4-flash");
    expect(ids).not.toContain("Qwen3.5-4B-Q4_K_M");
    const qwen38 = curated.families.find((family) => family.familyId === "qwen3.8-27b")!;
    expect(qwen38).toMatchObject({ curated: true, label: "Qwen3.8 27B" });
    // Dense KV: offered up to Hermes' 144K ladder target, not the trained 256K.
    expect(qwen38.variants[0]).toMatchObject({ status: "installed", contextTokens: 98304, maxContextTokens: 147456 });
    const qwen4 = curated.families.find((family) => family.familyId === "qwen4-35b-a3b")!;
    expect(qwen4.variants.map((variant) => [variant.quantization, variant.status, variant.maxContextTokens]))
      .toEqual([["UD-IQ4_XS", "available", 262144], ["UD-Q4_K_XL", "available", 262144]]);
    expect(curated.families.find((family) => family.familyId === "qwen3.5-4b")!.variants[0]).toMatchObject({ status: "installed", installedBytes: 2 * GB });
    expect(curated.families.find((family) => family.familyId === "qwen3.5-0.8b")).toBeUndefined();
  });

  it("shows Qwen4 as needing an engine update on an old llama.cpp instead of dropping it", () => {
    const curated = curateEngineSnapshot(snapshot({ engineId: "llamacpp", engineVersion: "b10000", families: [] }));
    const qwen4 = curated.families.find((family) => family.familyId === "qwen4-35b-a3b")!;
    expect(qwen4.variants[0]).toMatchObject({ status: "needs-engine-update", reason: expect.stringContaining("b12969") });
    const bonsai = curated.families.find((family) => family.familyId === "ternary-bonsai-2.5-27b")!;
    expect(bonsai.variants.map((variant) => variant.status)).toEqual(["unsupported", "needs-engine-update"]);
  });

  it("keeps other installed tags of an Ollama name next to the curated ones", () => {
    const curated = curateEngineSnapshot(snapshot({
      engineId: "ollama",
      engineVersion: "0.40.19",
      families: [{ familyId: "qwen3.5", label: "qwen3.5", variants: [
        { variantId: "qwen3.5:4b", model: "qwen3.5:4b", status: "installed" },
        { variantId: "qwen3.5:9b", model: "qwen3.5:9b", status: "installed" },
      ] }],
    }));
    expect(curated.families.find((family) => family.familyId === "qwen3.5-4b")!.variants[0]).toMatchObject({ model: "qwen3.5:4b", status: "installed" });
    expect(curated.families.find((family) => family.familyId === "qwen3.5")!.variants.map((variant) => variant.model)).toEqual(["qwen3.5:9b"]);
    expect(curated.families.find((family) => family.familyId === "qwen4-35b-a3b")!.variants[0]).toMatchObject({ model: "qwen4:35b-a3b", status: "needs-engine-update" });
    expect(curated.families.some((family) => family.familyId === "nemotron-3.5-bolt-74b")).toBe(false);
    expect(parseEngineSnapshot(curated)).toBeDefined();
  });
});

describe("strataEngineSnapshot", () => {
  const GIB = 1024 ** 3;
  const rows = (snapshot: EngineSnapshot) => Object.fromEntries(snapshot.families.map(family => [family.label, family.variants[0]!]));

  it("lists Strata's families with the served one installed under the id Hermes routes to", () => {
    const snapshot = strataEngineSnapshot({ state: "ready", family: "inkling-2-mini", model: "inkling-2-mini", contextTokens: 65536 },
      { memoryKind: "dedicated", gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB });
    expect(parseEngineSnapshot(snapshot)).toEqual(snapshot);
    expect(snapshot).toMatchObject({ engineId: "strata", connectionId: "strata", state: "ready" });
    const byLabel = rows(snapshot);
    expect(Object.keys(byLabel)).toEqual(["Qwen4 35B-A3B", "Qwen3.8-Flash-Next", "Ling-3.2-Air", "Inkling 2 Mini"]);
    expect(byLabel["Inkling 2 Mini"]).toMatchObject({ status: "installed", model: "inkling-2-mini", contextTokens: 65536 });
    expect(Object.values(byLabel).filter(variant => variant.status === "available")).toHaveLength(3);
  });

  it("marks families this device cannot run as unsupported and keeps an unlisted served model", () => {
    const small = rows(strataEngineSnapshot({ state: "ready", family: "hy4-flash", model: "hy4" },
      { memoryKind: "dedicated", gpuMemoryBytes: 8 * GIB, totalMemoryBytes: 16 * GIB }));
    expect(small["Qwen3.8-Flash-Next"]).toMatchObject({ status: "unsupported" });
    expect(small["Qwen4 35B-A3B"]!.status).toBe("available");
    expect(small["hy4"]).toMatchObject({ status: "installed", model: "hy4" });
    const cpu = strataEngineSnapshot({ state: "not-installed" }, { memoryKind: "host", totalMemoryBytes: 64 * GIB });
    expect(cpu.families.every(family => family.variants[0]!.status === "unsupported")).toBe(true);
  });
});

describe("avatarLlamaEngineSnapshot", () => {
  it("lists the tuned builds with downloaded ones installed and the served one at its window", () => {
    const snapshot = avatarLlamaEngineSnapshot({
      installed: true, build: "b12969",
      server: { state: "ready", model: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS", contextTokens: 262144 },
      models: [{ model: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS", bytes: 37 * GB }, { model: "my-own-model", bytes: GB }],
    });
    expect(parseEngineSnapshot(snapshot)).toEqual(snapshot);
    expect(snapshot).toMatchObject({ engineId: "avatar-llama", connectionId: "avatar-llama", state: "ready", engineVersion: "b12969" });
    const variants = snapshot.families.flatMap(family => family.variants);
    expect(variants.find(variant => variant.model === "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS"))
      .toMatchObject({ status: "installed", installedBytes: 37 * GB, placement: { grantedContextTokens: 262144 } });
    expect(variants.find(variant => variant.model === "my-own-model")).toMatchObject({ status: "installed" });
    expect(variants.filter(variant => variant.status === "available").length).toBeGreaterThan(0);
    expect(avatarLlamaEngineSnapshot({ installed: false, server: { state: "not-installed" }, models: [] }).state).toBe("not-installed");
  });

  it("downloads every file a build serves, verified, with its projector named after the model", () => {
    for (const family of CURATED_MODEL_FAMILIES) {
      for (const variant of family.variants.filter(item => item.engine === "avatar-llama")) {
        const serve = variant.serve!;
        const saved = serve.files.map(file => file.saveAs);
        expect(saved).toContain(serve.file);
        expect(serve.files.every(file => /^[0-9a-f]{64}$/u.test(file.sha256 ?? ""))).toBe(true);
        if (serve.mmproj) {
          expect(serve.mmproj).toBe(`mmproj-${variant.model}.gguf`);
          expect(saved).toContain(serve.mmproj);
          expect(family.capabilities).toContain("vision");
        }
      }
    }
  });
});
