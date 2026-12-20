import { firstReachable, type ModelConfig } from "./modelConfigs.js";
import { DEFAULT_AGENT_ID, type ProfileTemplate } from "./replicatedHistoryContract.js";

/**
 * The model config a profile runs. Only Avatar may run the shared `default`
 * config, and only when its template is absent. A specialist without a
 * template has no config, so it never borrows Avatar's.
 */
export function profileModelConfigId(profileId: string, template?: Pick<ProfileTemplate, "modelConfigId">): string | undefined {
  if (template?.modelConfigId) return template.modelConfigId;
  return profileId === DEFAULT_AGENT_ID ? "default" : undefined;
}

/**
 * Choose the first available conversation host from the active profile's
 * priority list (`spawnDeviceIds`, then `modelConfig.entries`).
 *
 * Returns `undefined` when no candidate host is online.
 */
export function selectHostFromProfilePriority(input: {
  candidates: readonly { deviceId: string }[];
  currentHostDeviceId?: string;
  agent?: Pick<ProfileTemplate, "spawnDeviceIds" | "modelConfigId">;
  modelConfig?: Pick<ModelConfig, "entries">;
}): { hostDeviceId?: string; matchedPriority: boolean } {
  const permitted = input.agent?.spawnDeviceIds ?? [];
  const available = new Set(input.candidates.map(device => device.deviceId));
  const eligible = permitted.length ? permitted.filter(id => available.has(id)) : [...available];
  if (!eligible.length) return { hostDeviceId: undefined, matchedPriority: false };

  const entries = input.modelConfig?.entries ?? [];
  if (permitted.length && entries.length) {
    const hostDeviceId = eligible.find(id => entries.some(entry => entry.kind === "cloud" || entry.deviceId === id));
    return { hostDeviceId, matchedPriority: Boolean(hostDeviceId) };
  }
  const first = firstReachable({ entries }, entry => entry.kind === "cloud" || eligible.includes(entry.deviceId));
  if (first?.kind === "local") return { hostDeviceId: first.deviceId, matchedPriority: true };
  if (entries.length && !first) return { hostDeviceId: undefined, matchedPriority: false };

  // Cloud models can run on any permitted computer. Without a device
  // preference keep an eligible host, then prefer a local fallback.
  const current = input.currentHostDeviceId;
  const local = entries.find(entry => entry.kind === "local" && eligible.includes(entry.deviceId));
  const hostDeviceId = permitted.length ? eligible[0]
    : current && available.has(current) ? current
    : local?.kind === "local" ? local.deviceId : eligible[0];
  return { hostDeviceId, matchedPriority: Boolean(first || permitted.length) };
}
