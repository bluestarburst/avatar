import {
  planQwenAutoSetup, strataBuild, type LocalHardware, type QwenAutoSetupPlan, type StrataBuild,
} from "@assistant/core/harness-fleet";
import type { ModelConfigEntry } from "@assistant/core/conversation";
import { isTauriEnvironment, strataEngine, type ManagedStrataStatus } from "../tauriBridge.js";
import { canRunAvatarLlama, prepareAvatarLlamaRoute } from "./avatarLlamaSetup.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";

/** Strata as Avatar runs it on this computer, or undefined outside the desktop app. */
export async function managedStrataStatus(): Promise<ManagedStrataStatus | undefined> {
  if (!isTauriEnvironment()) return undefined;
  return (await strataEngine({ operation: "status" }).catch(() => null)) ?? undefined;
}

function requestFor(model: string): StrataBuild & { model: string } {
  const build = strataBuild(model);
  if (!build) throw new Error(`${model} is not a Strata build Avatar runs.`);
  return { model, ...build };
}

/** Installs Strata when needed, downloads and prepares the build, and serves it. */
export async function setUpStrata(model: string, onProgress?: (message: string) => void): Promise<void> {
  onProgress?.("Downloading and preparing the model in Strata…");
  await strataEngine({ operation: "prepare", request: requestFor(model) });
  onProgress?.("Loading the model in Strata…");
  await loadStrata(model);
}

export async function loadStrata(model: string): Promise<void> {
  await strataEngine({ operation: "serve", request: requestFor(model) });
}

/** Deletes a prepared model; Strata stops first when it serves it. */
export async function removeStrata(model: string): Promise<void> {
  await strataEngine({ operation: "remove", model });
}

/** The plan for this computer: Strata first where it runs, Avatar llama.cpp behind it. */
export function planLocalSetup(hardware: LocalHardware, client: Pick<DeviceRuntimeClient, "local">, strata?: Pick<ManagedStrataStatus, "supported">) {
  const avatarLlama = canRunAvatarLlama(client);
  return planQwenAutoSetup(hardware, { avatarLlama, strata: avatarLlama && strata?.supported === true });
}

/**
 * Sets up a plan's Strata primary. When Strata cannot serve it, the plan
 * without Strata takes over, so setup still ends with a working model.
 */
export async function startStrataPrimary(input: {
  plan: QwenAutoSetupPlan;
  hardware: LocalHardware;
  client: Pick<DeviceRuntimeClient, "local">;
  onProgress?: (message: string) => void;
}): Promise<{ plan: QwenAutoSetupPlan; strataError?: string }> {
  const primary = input.plan.steps.find(step => step.role === "primary" && step.engine === "strata");
  if (!primary) return { plan: input.plan };
  try {
    await setUpStrata(primary.model, input.onProgress);
    return { plan: input.plan };
  } catch (failure) {
    const plan = planLocalSetup(input.hardware, input.client);
    if (!plan) throw failure;
    return { plan, strataError: failure instanceof Error ? failure.message : String(failure) };
  }
}

/**
 * Avatar's engines serve one model at a time, so a route to another installed
 * model loads it before the profile binds. A `strata` model Avatar did not
 * prepare belongs to the user's own Strata, which is left alone.
 */
export async function prepareLocalRoute(entry: ModelConfigEntry): Promise<void> {
  if (entry.kind !== "local" || entry.engine !== "strata") return prepareAvatarLlamaRoute(entry);
  if (!strataBuild(entry.model)) return;
  const status = await managedStrataStatus();
  if (status?.models.some(item => item.model === entry.model)) await loadStrata(entry.model);
}
