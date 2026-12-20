import { deviceMemoryBudget, type DeviceMemoryPlan } from "@assistant/core/harness-fleet";
import { DEFAULT_AGENT_ID, type ModelConfig, type NativeReplicationStore, type ProfileTemplate } from "@assistant/core/conversation";
import { friendlyModelName, presentLocalModels } from "@assistant/ui";
import type { DeviceView } from "./deviceSettingsSnapshot.js";

export interface MemoryProfile {
  profileId: string;
  spawnDeviceIds: readonly string[];
  configId: string;
  /** The profile's own GPU memory cap. */
  maxVramBytes?: number;
}

const GIB = 1024 ** 3;

/** The memory-plan view of one profile template. */
export function memoryProfile(template: Pick<ProfileTemplate, "templateId" | "spawnDeviceIds" | "modelConfigId" | "maxVramGb">): MemoryProfile {
  return {
    profileId: template.templateId,
    spawnDeviceIds: template.spawnDeviceIds,
    configId: template.modelConfigId,
    ...(typeof template.maxVramGb === "number" ? { maxVramBytes: Math.round(template.maxVramGb * GIB) } : {}),
  };
}

type ConfigLike = { configId: string; entries: ModelConfig["entries"] };

/** Host facts the existing fit check understands. Missing capacity means we cannot judge. */
export function planDeviceMemory(input: {
  deviceId: string;
  view?: DeviceView;
  profiles: readonly MemoryProfile[];
  configs: readonly ConfigLike[];
}): DeviceMemoryPlan | null {
  const ram = input.view?.hardware.ramBytes;
  const vram = input.view?.hardware.vramBytes;
  if ((ram == null || ram <= 0) && (vram == null || vram <= 0)) return null;
  return deviceMemoryBudget({
    deviceId: input.deviceId,
    host: {
      supported: true,
      memoryKind: input.view?.hardware.memoryKind ?? (vram ? "dedicated" : "unified"),
      totalRamBytes: ram ?? undefined,
      totalVramBytes: vram ?? undefined,
      maxVramPercent: input.view?.maxVramPercent,
    },
    envelopes: input.view?.envelopes,
    profiles: input.profiles,
    configs: input.configs,
  });
}

/** Reason to refuse a save, or null when every known device still fits. */
export async function refuseMemoryOverflow(input: {
  replica: NativeReplicationStore;
  views: ReadonlyMap<string, DeviceView>;
  profiles?: readonly MemoryProfile[];
  configs?: readonly ConfigLike[];
}): Promise<string | null> {
  const profiles = input.profiles ?? (await input.replica.profileTemplates())
    .flatMap((row) => row.kind === "profile_template_put" ? [memoryProfile(row.template)] : []);
  const configs = input.configs ?? (await input.replica.modelConfigs()).flatMap((row) => row.kind === "model_config_put"
    ? [{ configId: row.configId, entries: row.entries }] : []);
  for (const [deviceId, view] of input.views) {
    const plan = planDeviceMemory({ deviceId, view, profiles, configs });
    if (plan?.overflow) return plan.suggestion ?? plan.reason;
  }
  return null;
}

type LocalEntry = Extract<ModelConfig["entries"][number], { kind: "local" }>;

/** Without a measured envelope, a Q4 estimate from the parameter count in the name (`9B`, `E4B`). */
function estimatedEnvelope(model: string) {
  const params = /\bE?(\d+(?:\.\d+)?)B\b/.exec(friendlyModelName(model))?.[1];
  return params ? { modelId: model, peakRamBytes: Math.round((Number(params) * 0.6 + 1.5) * GIB) } : undefined;
}

/**
 * The default local model for a device: the largest installed model that the
 * existing fit check accepts when the built-in profiles all run it here. QA
 * leftovers and 64K copies are folded as in every model list.
 */
export function autoLocalModel(deviceId: string, view: DeviceView, profileIds: readonly string[]): LocalEntry | null {
  const measured = new Map((view.envelopes ?? []).map((envelope) => [envelope.modelId, envelope]));
  const sized = view.engines.flatMap(engine => presentLocalModels(engine.models)
    .map(({ id }) => ({ id, engine: engine.kind, envelope: measured.get(id) ?? estimatedEnvelope(id) })));
  const bytes = (envelope?: { peakRamBytes?: number; peakVramBytes?: number }) => envelope?.peakVramBytes ?? envelope?.peakRamBytes ?? 0;
  sized.sort((a, b) => bytes(b.envelope) - bytes(a.envelope));
  for (const { id, engine, envelope } of sized) {
    const entry: LocalEntry = { kind: "local", deviceId, engine, model: id };
    const plan = planDeviceMemory({
      deviceId,
      view: { ...view, envelopes: envelope ? [...(view.envelopes ?? []).filter((item) => item.modelId !== id), envelope] : view.envelopes },
      // Each profile names its own config. The candidate is assumed to be every built-in profile's model.
      profiles: profileIds.map((profileId) => ({ profileId, spawnDeviceIds: [], configId: profileId === DEFAULT_AGENT_ID ? "default" : "performance" })),
      configs: [{ configId: "default", entries: [entry] }, { configId: "performance", entries: [entry] }],
    });
    if (!plan || !plan.overflow) return entry;
  }
  return null;
}
