import { describe, expect, it } from "vitest";
import { LlamacppEngineAdapter } from "../src/hermes/llamacppEngine.js";
import type { HermesModelsCommand, HermesModelsResult } from "../src/hermes/managementAdapter.js";

const GIB = 1024 ** 3;

const status: HermesModelsResult = {
  status: "ok",
  backend: "cuda",
  engineTag: "b9000",
  running: true,
  installedBackends: ["cuda"],
  models: [
    { modelId: "gemma-4-12b-Q8_0", sizeBytes: 12 * GIB, loaded: true, placement: { grantedContextTokens: 131072, spilled: true } },
    { modelId: "Mistral-Small-Q5_K_M", sizeBytes: 9 * GIB, loaded: false },
  ],
  catalogModels: [
    { id: "qwen3.6-27b", label: "Qwen3.6 27B", modelId: "Qwen3.6-27B-Q4_K_M", quantization: "Q4_K_M", sizeBytes: 17 * GIB, startWindow: 131072, nativeContext: 262144, fits: true, recommended: true },
    { id: "gemma4-12b", label: "Gemma 4 12B", modelId: "gemma-4-12b-Q4_K_M", downloadedModelId: "gemma-4-12b-Q8_0", quantization: "Q8_0", sizeBytes: 12 * GIB, startWindow: 65536, fits: true },
    { id: "huge-235b", label: "Huge 235B", sizeBytes: 140 * GIB, fits: false, blocker: "does_not_fit", unavailableReason: "Needs 140 GB" },
    { id: "next-9b", label: "Next 9B", fits: false, blocker: "needs_engine_update", unavailableReason: "Needs Hermes engine b9100" },
  ],
  jobs: [{ status: "ok", jobId: "dl1", kind: "model-download", state: "paused", phase: "downloading", doneBytes: 5 * GIB, totalBytes: 17 * GIB, canPause: false, canResume: true, modelId: "Qwen3.6-27B-Q4_K_M" }],
};

function hermes(results: Partial<Record<HermesModelsCommand["operation"], HermesModelsResult>> = {}) {
  const sent: HermesModelsCommand[] = [];
  const control = async (command: HermesModelsCommand) => {
    sent.push(command);
    return results[command.operation] ?? (command.operation === "local_runtime_status" ? status : { status: "ok" as const });
  };
  return { sent, adapter: new LlamacppEngineAdapter(control, "assistant-companion") };
}

describe("LlamacppEngineAdapter", () => {
  it("projects Hermes' catalog, staged quants and byte progress onto the engine contract", async () => {
    const snapshot = await hermes().adapter.snapshot();
    expect(snapshot.state).toBe("ready");
    expect(snapshot.engineVersion).toBe("b9000");
    const variant = (familyId: string) => snapshot.families.find((family) => family.familyId === familyId)?.variants[0];
    expect(variant("qwen3.6-27b")).toEqual({
      variantId: "Qwen3.6-27B-Q4_K_M", model: "Qwen3.6-27B-Q4_K_M", quantization: "Q4_K_M", status: "paused",
      downloadBytes: 17 * GIB, contextTokens: 131072, maxContextTokens: 262144, progress: { completedBytes: 5 * GIB, totalBytes: 17 * GIB },
    });
    expect(variant("gemma4-12b")).toMatchObject({
      variantId: "gemma-4-12b-Q8_0", status: "installed", installedBytes: 12 * GIB,
      placement: { grantedContextTokens: 131072, spilled: true },
    });
    expect(variant("Mistral-Small-Q5_K_M")?.placement).toBeUndefined();
    expect(variant("huge-235b")).toMatchObject({ status: "too-big", reason: "Needs 140 GB" });
    expect(variant("next-9b")?.status).toBe("needs-engine-update");
    expect(variant("Mistral-Small-Q5_K_M")).toMatchObject({ status: "installed" });
    expect(snapshot.families.find((family) => family.familyId === "Mistral-Small-Q5_K_M")?.curated).toBe(false);
    expect(snapshot.jobs).toEqual([{ jobId: "dl1", kind: "download", state: "paused", variantId: "Qwen3.6-27B-Q4_K_M", progress: { completedBytes: 5 * GIB, totalBytes: 17 * GIB } }]);
  });

  it("installs the engine on Hermes' chosen backend and reads a job's progress", async () => {
    const { sent, adapter } = hermes({
      local_runtime_install: { status: "ok", jobId: "in1" },
      local_runtime_job: { status: "ok", jobId: "in1", kind: "runtime-install", state: "running", doneBytes: 1, totalBytes: 4 },
    });
    expect(await adapter.install()).toEqual({ jobId: "in1", kind: "install", state: "running", progress: { completedBytes: 1, totalBytes: 4 } });
    expect(sent).toContainEqual({ operation: "local_runtime_install", backend: "cuda" });
    expect(await adapter.job("in1")).toMatchObject({ jobId: "in1", state: "running" });
  });

  it("updates the engine through Hermes' pin and install, and reads the job as an update", async () => {
    const { sent, adapter } = hermes({
      local_runtime_update_engine: { status: "ok", jobId: "in2" },
      local_runtime_job: { status: "ok", jobId: "in2", kind: "runtime-install", state: "running", doneBytes: 0, totalBytes: null },
    });
    expect(await adapter.update()).toEqual({ jobId: "in2", kind: "update", state: "running", progress: { completedBytes: 0 } });
    expect(sent).toContainEqual({ operation: "local_runtime_update_engine" });
  });

  it("resumes a paused download instead of starting a second one", async () => {
    const { sent, adapter } = hermes({ local_runtime_resume: { status: "ok", jobId: "dl1", state: "running", doneBytes: 5 * GIB, totalBytes: 17 * GIB, modelId: "Qwen3.6-27B-Q4_K_M" } });
    const job = await adapter.download("Qwen3.6-27B-Q4_K_M");
    expect(sent.map((command) => command.operation)).toEqual(["local_runtime_status", "local_runtime_resume"]);
    expect(job).toMatchObject({ jobId: "dl1", state: "running", progress: { completedBytes: 5 * GIB } });
  });

  it("reports a failed job's reason and leaves the retry to the person", async () => {
    const { sent, adapter } = hermes({
      local_runtime_download: { status: "ok", jobId: "dl2" },
      local_runtime_job: { status: "ok", jobId: "dl2", kind: "model-download", state: "error", doneBytes: 0, totalBytes: null, reason: "Connection reset" },
    });
    await expect(adapter.download("gemma-4-12b-Q4_K_M")).resolves.toMatchObject({ state: "failed", reason: "Connection reset" });
    expect(sent.filter((command) => command.operation === "local_runtime_download")).toHaveLength(1);
  });

  it("loads through the profile's Hermes activation and passes load options", async () => {
    const { sent, adapter } = hermes();
    const reference = await adapter.load("gemma-4-12b-Q8_0", { contextTokens: 98304, kvCacheType: "q8_0", draftMode: "off" });
    expect(reference).toEqual({ version: 1, provider: "llamacpp", connectionId: "llamacpp", model: "gemma-4-12b-Q8_0" });
    expect(sent).toEqual([{ operation: "local_runtime_select_profile", profileId: "assistant-companion", modelId: "gemma-4-12b-Q8_0", loadOptions: { contextTokens: 98304, kvCacheType: "q8_0", draftMode: "off" } }]);
  });

  it("unloads with eject, deletes with remove, and downloads browsed quants", async () => {
    const { sent, adapter } = hermes({ local_runtime_download_browsed: { status: "ok", jobId: null } });
    await adapter.unload("gemma-4-12b-Q8_0");
    await adapter.remove("gemma-4-12b-Q8_0");
    await expect(adapter.downloadBrowsed("unsloth/Qwen3.6-27B-GGUF", ["Qwen3.6-27B-UD-Q4_K_XL.gguf"])).resolves.toMatchObject({ state: "completed" });
    expect(sent.map((command) => command.operation)).toEqual(["local_runtime_eject", "local_runtime_remove", "local_runtime_download_browsed"]);
  });

  it("lists curated families first and downloads a build Hermes' catalog lacks from its Hugging Face files", async () => {
    const { sent, adapter } = hermes({ local_runtime_download_browsed: { status: "ok", jobId: null } });
    const { snapshot } = await adapter.read();
    const qwen4 = snapshot.families[0]!;
    expect(qwen4).toMatchObject({ familyId: "qwen4-35b-a3b", curated: true });
    // b9000 predates Qwen4's architecture: listed, but gated.
    expect(qwen4.variants[0]).toMatchObject({ variantId: "Qwen4-35B-A3B-UD-IQ4_XS", status: "needs-engine-update" });
    await adapter.download("Qwen3.5-4B-Q4_K_M");
    expect(sent.at(-1)).toEqual({ operation: "local_runtime_download_browsed", repo: "unsloth/Qwen3.5-4B-GGUF", paths: ["Qwen3.5-4B-Q4_K_M.gguf"] });
  });

  it("surfaces Hermes' refusal", async () => {
    const { adapter } = hermes({ local_runtime_remove: { status: "unavailable", reason: "Model not found" } });
    await expect(adapter.remove("missing")).rejects.toThrow("Model not found");
  });
});
