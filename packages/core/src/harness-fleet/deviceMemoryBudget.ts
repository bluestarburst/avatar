import { evaluateHostLocalAllocation, formatMemoryGb, type HostMemoryFacts } from "./dualLocalFit.js";
import type { LocalModelEnvelope } from "./modelCatalog.js";

export interface DeviceMemoryAssignment {
  profileId: string;
  /** Empty means the profile may spawn on any computer. */
  spawnDeviceIds: readonly string[];
  configId: string;
  /** Optional per-profile GPU memory cap. Larger models offload layers to system RAM. */
  maxVramBytes?: number;
}

export interface DeviceMemoryConfig {
  configId: string;
  entries: readonly (
    | { kind: "cloud"; provider: string; model: string }
    | { kind: "local"; deviceId: string; engine: string; model: string }
  )[];
}

export interface DeviceMemoryPlan {
  usedBytes: number;
  budgetBytes: number;
  reason: string;
  /** True only when RAM or VRAM is over the existing host budget. */
  overflow: boolean;
  missingMeasurements: boolean;
  /** Present when the assignment does not fit. The text names a smaller model or another host. */
  suggestion?: string;
  /** Profiles whose model is larger than their own GPU cap and will run partly from system RAM. */
  offloaded?: { profileId: string; needBytes: number; capBytes: number }[];
}

function residentBytes(envelope: LocalModelEnvelope | undefined, dedicated: boolean): number {
  if (!envelope) return 0;
  return dedicated ? (envelope.peakVramBytes ?? 0) : Math.max(envelope.peakRamBytes ?? 0, envelope.peakVramBytes ?? 0);
}

/**
 * Local-model memory that would be resident on one device.
 * Profiles that may spawn there together are summed by {@link evaluateHostLocalAllocation}.
 * Entries inside one profile are alternatives, so only the largest counts.
 */
export function deviceMemoryBudget(input: {
  deviceId: string;
  host: HostMemoryFacts | undefined;
  envelopes?: readonly LocalModelEnvelope[];
  profiles: readonly DeviceMemoryAssignment[];
  configs: readonly DeviceMemoryConfig[];
}): DeviceMemoryPlan {
  const envelopes = [...(input.envelopes ?? [])];
  const dedicated = input.host?.memoryKind === "dedicated";
  const byId = new Map(envelopes.map((envelope) => [envelope.modelId, envelope]));
  const roles: Record<string, string> = {};
  const offloaded: NonNullable<DeviceMemoryPlan["offloaded"]> = [];
  for (const profile of input.profiles) {
    if (profile.spawnDeviceIds.length > 0 && !profile.spawnDeviceIds.includes(input.deviceId)) continue;
    const configId = profile.configId || "default";
    const config = input.configs.find((item) => item.configId === configId);
    const local = (config?.entries ?? []).filter((entry) => entry.kind === "local" && entry.deviceId === input.deviceId);
    if (!local.length) continue;
    let best = local[0]!;
    let bestBytes = residentBytes(byId.get(best.model), dedicated);
    for (const entry of local.slice(1)) {
      const bytes = residentBytes(byId.get(entry.model), dedicated);
      if (bytes > bestBytes) {
        best = entry;
        bestBytes = bytes;
      }
    }
    const cap = profile.maxVramBytes;
    const envelope = byId.get(best.model);
    if (cap !== undefined && cap > 0 && envelope && bestBytes > cap) {
      offloaded.push({ profileId: profile.profileId, needBytes: bestBytes, capBytes: cap });
      if (dedicated) {
        // The capped copy keeps `cap` on the GPU and moves the rest to system RAM.
        const modelId = `${best.model}@gpu-${Math.floor(cap)}`;
        if (!byId.has(modelId)) {
          const capped = {
            ...envelope, modelId, peakVramBytes: Math.floor(cap),
            peakRamBytes: (envelope.peakRamBytes ?? 0) + (bestBytes - Math.floor(cap)),
          };
          byId.set(modelId, capped);
          envelopes.push(capped);
        }
        roles[profile.profileId] = modelId;
        continue;
      }
    }
    roles[profile.profileId] = best.model;
  }
  const evaluation = evaluateHostLocalAllocation(input.host, envelopes, roles);
  const overflow = evaluation.blockers.includes("insufficient_vram") || evaluation.blockers.includes("insufficient_ram");
  const offloadNote = offloaded.map(({ profileId, needBytes, capBytes }) =>
    `${profileId} needs ${formatMemoryGb(needBytes)} and is capped at ${formatMemoryGb(capBytes)}; extra layers run from system RAM`).join(". ");
  return {
    usedBytes: dedicated ? evaluation.usedVramBytes : evaluation.usedRamBytes,
    budgetBytes: dedicated ? evaluation.vramBudgetBytes : evaluation.ramBudgetBytes,
    reason: offloadNote && !overflow ? `${evaluation.reason} · ${offloadNote}` : evaluation.reason,
    overflow,
    missingMeasurements: evaluation.blockers.includes("unknown_local_model_envelope"),
    ...(overflow ? { suggestion: evaluation.reason } : {}),
    ...(offloaded.length ? { offloaded } : {}),
  };
}
