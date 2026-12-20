import type { HermesLocalRuntimeStatusResult } from "@assistant/adapters/browser";
import type { ModelConfigEntry } from "@assistant/core/conversation";
import { CURATED_MODEL_FAMILIES, LIVE_RAM_HEADROOM_BYTES, LIVE_VRAM_HEADROOM_BYTES } from "@assistant/core/harness-fleet";
import type { RouteMemory } from "./applyModelRoute.js";
import type { DeviceView } from "./deviceSettingsSnapshot.js";
import { freeAfterLoad, observeMemory, observedFootprint, observedPerformance, triedWithoutFootprint } from "./routeState.js";

type LocalEntry = Extract<ModelConfigEntry, { kind: "local" }>;

/** The starter only describes images; Dynamic mode never routes chat to it. */
const NOT_A_CHAT_MODEL = new Set(["qwen3.5-0.8b"]);
/** Free memory wanders this much on an idle desktop without any program taking it from a model. */
const FREE_MEMORY_JITTER_BYTES = 512 * 1024 ** 2;

/**
 * GPU memory and speed facts for routing on this computer, from Hermes'
 * llama.cpp runtime status: live free memory, the loaded models and the
 * window Hermes granted each. Reading them records a memory sample.
 *
 * Hermes fits and places a model when it loads it, keeping some weights in
 * system RAM when the GPU is short, so neither file size nor an earlier peak
 * says whether a model fits before it loads. A model that is not loaded counts
 * as fitting unless this app has seen what it took from GPU memory.
 */
export function localRouteMemory(input: {
  deviceId: string;
  view: DeviceView;
  runtime?: HermesLocalRuntimeStatusResult;
}): RouteMemory {
  const { deviceId, view, runtime } = input;
  const host = runtime?.host;
  const unified = host?.memoryKind === "unified";
  const available = unified ? host?.availableRamBytes : host?.availableVramBytes;
  const liveFree = host && host.memoryKind !== "host" && typeof available === "number" ? available : undefined;
  const headroom = unified ? LIVE_RAM_HEADROOM_BYTES : LIVE_VRAM_HEADROOM_BYTES;
  observeMemory({
    ...(liveFree === undefined ? {} : { freeBytes: liveFree }),
    models: (runtime?.models ?? []).map(row => ({
      engine: "llamacpp", model: row.modelId, loaded: row.loaded,
      ...(row.placement?.grantedContextTokens ? { grantedContextTokens: row.placement.grantedContextTokens } : {}),
    })),
  });
  // Only Hermes' llama.cpp runtime reports which models hold memory; other engines' models count as fitting.
  const hermesModel = (entry: LocalEntry) => entry.deviceId === deviceId && entry.engine === "llamacpp"
    ? runtime?.models?.find(row => row.modelId === entry.model) : undefined;
  return {
    freeBytes() {
      return liveFree === undefined ? undefined : liveFree - headroom;
    },
    needBytes(entry) {
      const row = hermesModel(entry);
      if (!row) return undefined;
      if (row.loaded) {
        // A loaded model holds its memory already. It stops fitting once other
        // programs take the headroom, or, when Hermes left less than that free
        // at load, once free memory falls below what was left.
        const settled = freeAfterLoad();
        return settled === undefined ? 0 : Math.min(0, settled - FREE_MEMORY_JITTER_BYTES - headroom);
      }
      const footprint = observedFootprint(entry.engine, entry.model);
      if (footprint !== undefined) return footprint;
      return triedWithoutFootprint(entry.engine, entry.model) ? Number.POSITIVE_INFINITY : undefined;
    },
    performance(entry) {
      return observedPerformance(entry.engine, entry.model);
    },
    dynamicEntries() {
      return curatedChatEntries(deviceId, view);
    },
  };
}

/** This computer's installed curated chat models, best first: what a Dynamic config may route to. */
export function curatedChatEntries(deviceId: string, view: DeviceView): LocalEntry[] {
  return CURATED_MODEL_FAMILIES.flatMap(family => NOT_A_CHAT_MODEL.has(family.familyId) ? [] : family.variants.flatMap(variant =>
    view.engines.find(engine => engine.kind === variant.engine)?.models.includes(variant.model)
      ? [{ kind: "local" as const, deviceId, engine: variant.engine, model: variant.model }] : []));
}
