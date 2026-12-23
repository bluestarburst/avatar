import { LlamacppEngineAdapter } from "@assistant/adapters/browser";
import type { DeviceRuntimeSnapshot } from "@assistant/core/browser";
import { saveComputerModels } from "../settings/builtinModelConfigs.js";
import { type NativeReplicationStore } from "@assistant/core/conversation";
import {
  describeQwenAutoSetup,
  loadOptionsFromRecommendation,
  resolveLocalModelDefault,
  type EngineJob,
  type LocalHardware,
  type QwenAutoSetupPlan,
} from "@assistant/core/harness-fleet";
import type { DeviceRuntimeClient } from "../settings/deviceRuntimeClient.js";
import { downloadAvatarLlama, loadAvatarLlama } from "../settings/avatarLlamaSetup.js";
import { managedStrataStatus, planLocalSetup, startStrataPrimary } from "../settings/strataSetup.js";
import { readAvatarLlamaDefault } from "../settings/avatarLlamaDefaults.js";

const JOB_PROGRESS_MS = 1_500;

/** Polls only while Hermes still owns an in-flight job. Completed/synthetic
 *  jobs (e.g. `installed:…` when the model is already on disk) must not be
 *  sent as `local_runtime_job` — those ids fail Hermes' jobId allowlist. */
async function waitForJob(adapter: LlamacppEngineAdapter, job: EngineJob) {
  let current = job;
  while (current.state === "running" || current.state === "queued") {
    await new Promise(resolve => window.setTimeout(resolve, JOB_PROGRESS_MS));
    current = await adapter.job(current.jobId);
  }
  if (current.state === "failed") throw new Error(current.reason ?? "The download did not finish.");
}

/**
 * Hardware-aware local model setup used by first-run onboarding and Computer & runtimes.
 * Writes the default model config when a replica is available.
 */
export async function runLocalAutoSetup(input: {
  client: DeviceRuntimeClient;
  snapshot: DeviceRuntimeSnapshot | null;
  replica?: Pick<NativeReplicationStore, "modelConfigs" | "putModelConfig">;
  onProgress?(message: string): void;
  onSnapshot?(snapshot: DeviceRuntimeSnapshot): void;
}): Promise<{ plan: QwenAutoSetupPlan; summary: string }> {
  const hardware = input.snapshot?.hardware;
  if (!hardware) throw new Error("This computer’s hardware details are still loading.");
  const memory: LocalHardware = {
    memoryKind: (hardware.memoryKind === "dedicated" || hardware.memoryKind === "unified" ? hardware.memoryKind : "host"),
    gpuMemoryBytes: hardware.vramBytes ?? 0,
    totalMemoryBytes: hardware.ramBytes ?? 0,
  };
  const planned = planLocalSetup(memory, input.client, input.client.local ? await managedStrataStatus() : undefined);
  if (!planned) throw new Error("No local model fits this computer yet. Connect a cloud provider instead.");

  const adapter = new LlamacppEngineAdapter(command => input.client.manageModels(command));
  input.onProgress?.(`Setting up ${describeQwenAutoSetup(planned)}…`);
  const { plan, strataError } = await startStrataPrimary({ plan: planned, hardware: memory, client: input.client, onProgress: input.onProgress });
  if (strataError) input.onProgress?.(`${strataError} Using Avatar llama.cpp instead…`);
  const needsHermes = plan.steps.some(step => step.engine === "llamacpp");
  const launch = resolveLocalModelDefault(memory, readAvatarLlamaDefault(plan.recommendation.tier)) ?? plan.recommendation;

  let engine = needsHermes ? await adapter.read() : { snapshot: undefined };
  if (needsHermes) {
    if (!engine.snapshot || engine.snapshot.state === "not-installed") {
      input.onProgress?.("Installing Hermes built-in…");
      const job = await adapter.install();
      if (job) await waitForJob(adapter, job);
      engine = await adapter.read();
    } else if (engine.snapshot.state === "needs-update") {
      input.onProgress?.("Updating Hermes built-in…");
      const job = await adapter.update();
      if (job) await waitForJob(adapter, job);
      engine = await adapter.read();
    }
  }

  for (const step of plan.steps) {
    if (step.engine === "strata") continue;
    input.onProgress?.(`Downloading ${step.label}…`);
    if (step.engine === "avatar-llama") {
      await downloadAvatarLlama(step.model, input.onProgress);
    } else if (step.engine === "llamacpp") {
      const installed = engine.snapshot?.families.some(family =>
        family.variants.some(variant => variant.model === step.model && variant.status === "installed"));
      if (!installed) {
        const job = await adapter.download(step.model);
        await waitForJob(adapter, job);
        engine = await adapter.read();
      }
    } else {
      const already = input.snapshot?.ollama?.models.includes(step.model);
      if (!already) {
        const result = await input.client.setupModel(step.model);
        if (result.snapshot) input.onSnapshot?.(result.snapshot);
        if (result.alreadyRunning) throw new Error("Another model download is already running on this device.");
      }
    }
  }

  const primary = plan.steps.find(step => step.role === "primary") ?? plan.steps[0]!;
  if (primary.engine === "avatar-llama") {
    input.onProgress?.(`Loading ${primary.label}…`);
    await loadAvatarLlama(primary.model, launch);
  } else if (primary.engine === "llamacpp") {
    input.onProgress?.(`Loading ${primary.label}…`);
    await adapter.load(primary.model, loadOptionsFromRecommendation(launch));
  }

  if (input.replica?.putModelConfig) {
    input.onProgress?.("Saving the default model config…");
    await saveComputerModels(input.replica, input.client.deviceId, plan.steps.map(step => ({
      kind: "local" as const, deviceId: input.client.deviceId, engine: step.engine, model: step.model,
    })));
  }

  return { plan, summary: describeQwenAutoSetup(plan) };
}
