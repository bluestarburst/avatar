import { describe, expect, it } from "vitest";
import {
  catalogHasReadyModel,
  deviceModelCatalogSchema,
  installedEngineVariants,
  parseEngineSnapshot,
  readyCatalogModels,
  type EngineSnapshotInput,
} from "../src/harness-fleet/index.js";

const qwenSnapshot: EngineSnapshotInput = {
  version: 1,
  engineId: "llamacpp",
  connectionId: "llamacpp",
  label: "llama.cpp",
  state: "ready",
  engineVersion: "b6500",
  families: [{
    familyId: "qwen3.5-8b",
    label: "Qwen3.5 8B",
    capabilities: ["tools", "vision"],
    curated: true,
    variants: [
      { variantId: "qwen3.5-8b-q4", model: "qwen3.5-8b-Q4_K_M", quantization: "Q4_K_M", status: "installed", installedBytes: 5_000_000_000 },
      { variantId: "qwen3.5-8b-q8", model: "qwen3.5-8b-Q8_0", quantization: "Q8_0", status: "available", downloadBytes: 8_500_000_000 },
    ],
  }],
  jobs: [],
};

describe("engine snapshot contract", () => {
  it("parses a family with two quants in mixed installed and available states", () => {
    const snapshot = parseEngineSnapshot(qwenSnapshot)!;
    expect(snapshot.families[0]!.variants.map((variant) => [variant.quantization, variant.status]))
      .toEqual([["Q4_K_M", "installed"], ["Q8_0", "available"]]);
    expect(installedEngineVariants(snapshot).map(({ family, variant }) => [family.familyId, variant.model]))
      .toEqual([["qwen3.5-8b", "qwen3.5-8b-Q4_K_M"]]);
  });

  it("keeps every known status and maps unknown statuses instead of rejecting the snapshot", () => {
    const statuses = ["installed", "downloading", "paused", "available", "too-big", "needs-engine-update", "unsupported", "quarantined"];
    const snapshot = parseEngineSnapshot({
      ...qwenSnapshot,
      state: "hibernating",
      families: [{
        familyId: "mixed",
        label: "Mixed",
        variants: statuses.map((status) => ({ variantId: status, model: `m-${status}`, status })),
      }],
      jobs: [{ jobId: "j1", kind: "defragment", state: "throttled", variantId: "downloading", progress: { completedBytes: 10, totalBytes: 100 } }],
    })!;
    expect(snapshot.state).toBe("unknown");
    expect(snapshot.families[0]!.variants.map((variant) => variant.status))
      .toEqual([...statuses.slice(0, 7), "unknown"]);
    expect(snapshot.jobs).toEqual([{ jobId: "j1", kind: "unknown", state: "unknown", variantId: "downloading", progress: { completedBytes: 10, totalBytes: 100 } }]);
    // A normalized snapshot round-trips unchanged.
    expect(parseEngineSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it("rejects snapshots that break the contract", () => {
    expect(parseEngineSnapshot({ ...qwenSnapshot, version: 2 })).toBeUndefined();
    expect(parseEngineSnapshot({ ...qwenSnapshot, families: [{ familyId: "empty", label: "Empty", variants: [] }] })).toBeUndefined();
    expect(parseEngineSnapshot({ ...qwenSnapshot, families: [{ ...qwenSnapshot.families[0]!, apiKey: "x" }] })).toBeUndefined();
  });

  it("carries engines on the catalog without changing readiness readers", () => {
    const catalog = deviceModelCatalogSchema.parse({
      version: 1,
      deviceId: "pc",
      connections: [{
        connectionId: "llamacpp", provider: "llamacpp", name: "llama.cpp", kind: "local", configured: true,
        models: [{ model: "qwen3.5-8b-Q4_K_M", ready: true }],
      }],
      engines: [qwenSnapshot],
    });
    expect(catalog.engines?.[0]?.families[0]?.variants).toHaveLength(2);
    expect(readyCatalogModels(catalog).map((reference) => reference.model)).toEqual(["qwen3.5-8b-Q4_K_M"]);
    // An available variant in a snapshot is not a ready model.
    expect(catalogHasReadyModel(catalog, { version: 1, provider: "llamacpp", connectionId: "llamacpp", model: "qwen3.5-8b-Q8_0" })).toBe(false);
  });
});
