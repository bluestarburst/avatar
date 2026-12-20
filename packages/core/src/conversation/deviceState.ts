import { z } from "zod";

const id = z.string().min(1).max(128);

export const assistantDeviceCapabilitiesSchema = z.object({
  version: z.literal(1),
  os: z.enum(["darwin", "win32", "linux", "unknown"]),
  arch: z.string().max(32).optional(),
  cpu: z.string().max(128),
  cpuThreads: z.number().int().min(0).max(4096),
  ramGiB: z.number().min(0).max(65536),
  gpu: z.string().max(128),
  vramClass: z.enum(["unknown", "shared", "under8", "8to15", "16to23", "24plus"]),
  power: z.enum(["ac", "battery", "unknown"]),
  alwaysOn: z.boolean(),
  localModelReady: z.boolean(),
  hermesReady: z.boolean(),
}).strict();

/** Small product presence projection, never a tool or inference route registry. */
export type AssistantDeviceCapabilities = z.infer<typeof assistantDeviceCapabilitiesSchema>;

export const skillPortabilitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("portable") }).strict(),
  z.object({ kind: z.literal("os"), os: z.enum(["darwin", "win32", "linux"]) }).strict(),
  z.object({ kind: z.literal("device"), deviceId: id }).strict(),
]);
export type SkillPortability = z.infer<typeof skillPortabilitySchema>;

export const deviceStateValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("memory"),
    provider: id,
    profile: id,
    text: z.string().max(16384),
  }).strict(),
  z.object({
    kind: z.literal("user"),
    profile: id,
    text: z.string().max(16384),
  }).strict(),
  z.object({
    kind: z.literal("skill"),
    profile: id,
    name: id,
    portability: skillPortabilitySchema,
    // Only portable content travels. Other skills expose an availability descriptor.
    files: z.record(z.string().max(256), z.string().max(65536)).nullable(),
  }).strict(),
]).superRefine((value, ctx) => {
  if (value.kind === "skill" && value.portability.kind !== "portable" && value.files !== null) {
    ctx.addIssue({ code: "custom", message: "Non-portable skill contents must remain local." });
  }
  if (value.kind === "skill" && value.files) {
    if (!value.files["SKILL.md"] || Object.keys(value.files).length > 64) {
      ctx.addIssue({ code: "custom", message: "Invalid portable skill package." });
    }
    for (const path of Object.keys(value.files)) {
      if (
        !/^(SKILL\.md|(?:scripts|references|templates|assets)\/[a-zA-Z0-9_./-]+)$/.test(path)
        || path.split("/").some((part) => !part || part === "." || part === "..")
        || path.includes("\\")
      ) {
        ctx.addIssue({ code: "custom", message: "Unsafe skill package path." });
      }
    }
  }
});

export const deviceStateEntrySchema = z.object({
  entryId: id,
  key: z.string().min(1).max(512),
  deviceId: id,
  observedAt: z.string().datetime({ offset: true }),
  parents: z.array(id).max(4096),
  value: deviceStateValueSchema.nullable(),
}).strict();
export type DeviceStateEntry = z.infer<typeof deviceStateEntrySchema>;

export const hostAuthoritySchema = z.object({
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  deviceId: id,
  claimId: id,
}).strict();
export type HostAuthority = z.infer<typeof hostAuthoritySchema>;

export const deviceStateSnapshotSchema = z.object({
  version: z.literal(1),
  accountId: id,
  entries: z.array(deviceStateEntrySchema).max(4096),
  authority: hostAuthoritySchema.nullable(),
}).strict().superRefine((value, ctx) => {
  if (new TextEncoder().encode(JSON.stringify(value)).length > 700 * 1024) {
    ctx.addIssue({
      code: "custom",
      message: "Device state exceeds the bounded sync budget; no data was truncated.",
    });
  }
});
export type DeviceStateSnapshot = z.infer<typeof deviceStateSnapshotSchema>;

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function compareHostAuthority(a: HostAuthority, b: HostAuthority): number {
  return a.generation - b.generation
    || compare(a.deviceId, b.deviceId)
    || compare(a.claimId, b.claimId);
}

/** Immutable union: same identity with different content is corruption, never LWW. */
export function mergeDeviceState(a: DeviceStateSnapshot, b: DeviceStateSnapshot): DeviceStateSnapshot {
  a = deviceStateSnapshotSchema.parse(a);
  b = deviceStateSnapshotSchema.parse(b);
  if (a.accountId !== b.accountId) {
    throw new Error("Device state belongs to another account.");
  }
  const entries = new Map<string, DeviceStateEntry>();
  for (const input of [...a.entries, ...b.entries]) {
    const entry = { ...input, parents: [...new Set(input.parents)].sort(compare) };
    const prior = entries.get(entry.entryId);
    if (prior && stable(prior) !== stable(entry)) {
      throw new Error("Conflicting immutable device-state identity.");
    }
    entries.set(entry.entryId, entry);
  }
  // Validate a closed acyclic history; a missing parent must never erase a fact.
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (entry: DeviceStateEntry) => {
    if (visited.has(entry.entryId)) return;
    if (visiting.has(entry.entryId)) throw new Error("Cyclic device-state history.");
    visiting.add(entry.entryId);
    for (const parentId of entry.parents) {
      const parent = entries.get(parentId);
      if (!parent || parent.key !== entry.key) {
        throw new Error("Missing or foreign device-state parent.");
      }
      visit(parent);
    }
    visiting.delete(entry.entryId);
    visited.add(entry.entryId);
  };
  for (const entry of entries.values()) visit(entry);
  const authority = !a.authority
    ? b.authority
    : !b.authority
      ? a.authority
      : compareHostAuthority(a.authority, b.authority) >= 0
        ? a.authority
        : b.authority;
  return deviceStateSnapshotSchema.parse({
    ...a,
    authority,
    entries: [...entries.values()].sort((x, y) => compare(x.entryId, y.entryId)),
  });
}

export function deviceStateHeads(snapshot: DeviceStateSnapshot): DeviceStateEntry[] {
  const retired = new Set(snapshot.entries.flatMap((entry) => entry.parents));
  return snapshot.entries
    .filter((entry) => !retired.has(entry.entryId))
    .sort((a, b) => compare(a.key, b.key) || compare(a.entryId, b.entryId));
}

export function claimHostAuthority(
  current: HostAuthority | null | undefined,
  deviceId: string,
  claimId: string,
): HostAuthority {
  return {
    generation: (current?.generation ?? 0) + 1,
    deviceId,
    claimId,
  };
}

/** Reject stale handoff claims; equal generation is never enough to steal the host. */
export function acceptHostAuthorityClaim(
  current: HostAuthority | null | undefined,
  claim: HostAuthority | null | undefined,
  expectedDeviceId: string,
): HostAuthority {
  if (!claim || claim.deviceId !== expectedDeviceId) {
    throw new Error("Stale host handoff generation.");
  }
  if (current && compareHostAuthority(claim, current) <= 0) {
    throw new Error("Stale host handoff generation.");
  }
  return claim;
}

export function skillCanInstall(
  value: Extract<NonNullable<DeviceStateEntry["value"]>, { kind: "skill" }>,
): boolean {
  return value.portability.kind === "portable" && value.files !== null;
}

export function portableSkillHeads(snapshot: DeviceStateSnapshot): DeviceStateEntry[] {
  return deviceStateHeads(snapshot).filter((entry) =>
    entry.value?.kind === "skill" && skillCanInstall(entry.value));
}

export function skillAvailabilityLabel(
  value: Extract<NonNullable<DeviceStateEntry["value"]>, { kind: "skill" }>,
  local: { os: AssistantDeviceCapabilities["os"]; deviceId: string },
): string {
  if (value.portability.kind === "portable") return "portable";
  if (value.portability.kind === "os") {
    return value.portability.os === local.os
      ? `available on this ${value.portability.os} device`
      : `available on ${value.portability.os}`;
  }
  return value.portability.deviceId === local.deviceId
    ? "available on this device"
    : `available on ${value.portability.deviceId}`;
}

export function scoreAssistantHostCapabilities(capabilities: AssistantDeviceCapabilities): number {
  return (capabilities.alwaysOn ? 10000 : 0)
    + (capabilities.power === "ac" ? 1000 : capabilities.power === "battery" ? -1000 : 0)
    + ({ unknown: 0, shared: 100, under8: 150, "8to15": 300, "16to23": 500, "24plus": 800 }[capabilities.vramClass])
    + Math.min(capabilities.ramGiB, 512)
    + Math.min(capabilities.cpuThreads, 128)
    + (capabilities.localModelReady ? 500 : 0)
    + (capabilities.hermesReady ? 2000 : 0);
}

/**
 * Prefer the most capable always-on Hermes-ready device. Ties break on durable device id.
 * Gateway/composer routing consumes `AssistantDeviceCapabilities` separately; this helper only
 * ranks conversation-host suitability.
 */
export function suggestAssistantHost<T extends {
  deviceId: string;
  assistantCapabilities?: AssistantDeviceCapabilities;
}>(devices: T[]): T | undefined {
  return [...devices]
    .filter((device) => device.assistantCapabilities?.hermesReady)
    .sort((a, b) =>
      scoreAssistantHostCapabilities(b.assistantCapabilities!)
        - scoreAssistantHostCapabilities(a.assistantCapabilities!)
      || compare(a.deviceId, b.deviceId))[0];
}

export function describeHostSuggestion(device: {
  displayName: string;
  assistantCapabilities?: AssistantDeviceCapabilities;
}): string {
  const capabilities = device.assistantCapabilities;
  const gpu = capabilities?.gpu && capabilities.gpu !== "unknown" ? capabilities.gpu : null;
  if (gpu) return `${device.displayName} has a ${gpu}; host there?`;
  if (capabilities?.vramClass === "24plus") {
    return `${device.displayName} has a high-VRAM GPU; host there?`;
  }
  if (capabilities?.alwaysOn) {
    return `${device.displayName} looks always-on; host there?`;
  }
  return `Host on ${device.displayName}?`;
}

/** Outbox envelopes stay fenced to the enrollment epoch that signed them. */
export function outboxTargetsCurrentHost(
  envelope: { targetDeviceId: string; pairingEpoch: string; hostEpoch: string },
  host: { hostDeviceId: string; enrollmentEpoch: string; hostEpoch: string },
): boolean {
  return envelope.targetDeviceId === host.hostDeviceId
    && envelope.pairingEpoch === host.enrollmentEpoch
    && envelope.hostEpoch === host.hostEpoch;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => compare(a, b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stable(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
