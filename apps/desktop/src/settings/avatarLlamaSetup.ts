import type { ModelConfigEntry } from "@assistant/core/conversation";
import {
  avatarServeForHardware,
  avatarServeFromDefault,
  curatedVariant,
  recommendLocalModel,
  type LocalModelDefault,
} from "@assistant/core/harness-fleet";
import { fastLlama, isTauriEnvironment, serveFastLlamaVariant, type FastLlamaStatus } from "../tauriBridge.js";
import { readAvatarLlamaDefault } from "./avatarLlamaDefaults.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";

/** True where Auto set up can run Avatar's own llama.cpp: this computer, in the desktop app. */
export function canRunAvatarLlama(client: Pick<DeviceRuntimeClient, "local">): boolean {
  return client.local && isTauriEnvironment();
}

function serveFor(model: string, recommendation?: LocalModelDefault) {
  const serve = curatedVariant("avatar-llama", model)?.variant.serve;
  if (!serve) throw new Error(`${model} is not an Avatar llama.cpp model.`);
  return recommendation ? avatarServeFromDefault(serve, recommendation) : serve;
}

/** Installs Avatar llama.cpp and downloads the curated variant's files without serving. */
export async function downloadAvatarLlama(model: string, onProgress?: (message: string) => void): Promise<void> {
  const serve = serveFor(model);
  const status = await avatarLlamaStatus();
  if (!status) throw new Error("Avatar llama.cpp runs only in the desktop app.");
  if (!status.installed) {
    onProgress?.("Installing Avatar llama.cpp…");
    await fastLlama({ operation: "install" });
  }
  onProgress?.("Downloading the model…");
  await fastLlama({ operation: "download", files: [...serve.files] });
}

/** Installs Avatar llama.cpp, downloads the curated variant's files and serves it. */
export async function setUpAvatarLlama(
  model: string,
  onProgress?: (message: string) => void,
  recommendation?: LocalModelDefault,
): Promise<void> {
  const serve = serveFor(model, recommendation);
  await serveFastLlamaVariant(serve, onProgress);
}

/** Avatar llama.cpp's state on this computer, or undefined outside the desktop app. */
export async function avatarLlamaStatus(): Promise<FastLlamaStatus | undefined> {
  if (!isTauriEnvironment()) return undefined;
  return (await fastLlama({ operation: "status" }).catch(() => null) as FastLlamaStatus | null) ?? undefined;
}

/** Serves a downloaded curated model with its catalog settings, optionally overlaid by a hardware-tier default. */
export async function loadAvatarLlama(model: string, recommendation?: LocalModelDefault): Promise<void> {
  const serve = serveFor(model, recommendation);
  const { files: _files, ...request } = serve;
  await fastLlama({ operation: "serve", request });
}

/** Deletes a downloaded model; the engine stops first when it serves it. */
export async function removeAvatarLlama(model: string): Promise<void> {
  await fastLlama({ operation: "remove", model });
}

/**
 * Avatar llama.cpp serves one model at a time and Hermes lists only that one,
 * so a route to another installed model loads it before the profile binds.
 * Serving is idempotent: the request for this computer keeps a server that
 * already runs it, and relaunches one started with other settings.
 */
export async function prepareAvatarLlamaRoute(entry: ModelConfigEntry): Promise<void> {
  if (entry.kind !== "local" || entry.engine !== "avatar-llama") return;
  const status = await avatarLlamaStatus();
  const curated = curatedVariant("avatar-llama", entry.model);
  if (!curated?.variant.serve || !status) return;
  if (status.server.model !== entry.model && !status.models.some(item => item.model === entry.model)) {
    throw new Error(`${entry.model} is not downloaded to Avatar llama.cpp.`);
  }
  const tier = recommendLocalModel(status.hardware)?.tier;
  const { files: _files, ...request } = avatarServeForHardware(curated.family.familyId, curated.variant.serve, status.hardware,
    tier ? readAvatarLlamaDefault(tier) : undefined);
  await fastLlama({ operation: "serve", request });
}
