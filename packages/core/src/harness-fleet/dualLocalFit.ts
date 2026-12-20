import type { HermesModelReference } from "./assistantRoles.js";
import type {
  DeviceLocalRuntimeProjection,
  DeviceModelCatalog,
  LocalModelEnvelope,
} from "./modelCatalog.js";
import type { PickerDeviceStatus } from "./targetRouting.js";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Memory reserve and paired-runtime overhead constants for host allocation estimates. */
export const MIN_RAM_RESERVE_BYTES = 4 * GIB;
export const RAM_RESERVE_FRACTION = 0.30;
export const VRAM_MARGIN_FLOOR_BYTES = 2 * GIB;
/** Share of GPU memory local models may use unless a host sets its own cap. Never 100%. */
export const DEFAULT_MAX_VRAM_PERCENT = 75;
export const MIN_MAX_VRAM_PERCENT = 25;
export const MAX_MAX_VRAM_PERCENT = 95;
/** Default reserve for the OS, other apps and voice: 100% minus {@link DEFAULT_MAX_VRAM_PERCENT}. */
export const VRAM_MARGIN_FRACTION = (100 - DEFAULT_MAX_VRAM_PERCENT) / 100;
export const LIVE_VRAM_HEADROOM_BYTES = 1 * GIB;
export const LIVE_RAM_HEADROOM_BYTES = 2 * GIB;
export const PAIRED_RUNTIME_OVERHEAD_VRAM_BYTES = 256 * MIB;
export const PAIRED_RUNTIME_OVERHEAD_RAM_BYTES = 512 * MIB;
export const MIN_LOCAL_SERVED_CONTEXT_TOKENS = 65_536;

export type LocalEngineMode = "shared-router" | "paired-runtime";

export type LocalAllocationBlocker =
  | "runtime_unsupported"
  | "unknown_local_model_envelope"
  | "insufficient_vram"
  | "insufficient_ram"
  | "insufficient_context";

export interface HostMemoryFacts {
  supported?: boolean;
  memoryKind?: "host" | "dedicated" | "unified";
  totalRamBytes?: number;
  availableRamBytes?: number;
  reservedRamBytes?: number;
  totalVramBytes?: number;
  availableVramBytes?: number;
  ownRamBytes?: number;
  ownVramBytes?: number;
  engineTag?: string;
  /** Host-wide cap on GPU (or unified) memory for local models, 25–95. Defaults to 75. */
  maxVramPercent?: number;
}

/** A valid host cap, or the default when it is missing or out of range. */
export function effectiveMaxVramPercent(value: number | undefined | null): number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_MAX_VRAM_PERCENT && value <= MAX_MAX_VRAM_PERCENT
    ? value : DEFAULT_MAX_VRAM_PERCENT;
}

/** The share of `totalBytes` local models may use under the host cap. */
export function cappedGpuBytes(totalBytes: number, maxVramPercent?: number | null): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.floor((Math.floor(totalBytes) * effectiveMaxVramPercent(maxVramPercent)) / 100);
}

export interface LocalAllocationRequirements {
  minContextTokens: number;
}

export interface HostLocalAllocationEvaluation {
  fitsSimultaneously: boolean;
  engineMode: LocalEngineMode;
  distinctModels: string[];
  runtimeRevisions: string[];
  usedVramBytes: number;
  vramBudgetBytes: number;
  usedRamBytes: number;
  ramBudgetBytes: number;
  headroomBytes: number;
  blockers: LocalAllocationBlocker[];
  reason: string;
}

export interface RoleModelAssignmentInput {
  deviceId: string;
  model: HermesModelReference;
  /** Optional profile label used in human-readable fit refusal messages (e.g. "Avatar"). */
  profileLabel?: string;
}

export interface RoleTargetHostInput {
  deviceId: string;
  displayName?: string;
  status?: PickerDeviceStatus;
}

export interface EvaluatedRoleModelOption {
  reference: HermesModelReference;
  label: string;
  kind: "local" | "cloud";
  connectionName: string;
  ready: boolean;
  selectable: boolean;
  disabledReason?: string;
  fitBadge?: string;
  engineMode?: LocalEngineMode;
  memoryBytes?: number;
  staged?: boolean;
  policy?: "auto" | "manual";
}

export function formatMemoryGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.0 GB";
  return `${(bytes / GIB).toFixed(1)} GB`;
}

/**
 * "Needs X (Y budget)" for an over-budget fit: the need rounds up and the
 * budget down, with a second decimal when one would show equal numbers.
 */
function formatOverBudget(needBytes: number, budgetBytes: number, kind: "RAM" | "VRAM", peerSuffix = ""): string {
  const at = (digits: number) => {
    const scale = 10 ** digits;
    // The epsilon keeps float noise (5.6 stored as 5.5999…) from moving a value.
    const need = Math.ceil((needBytes / GIB) * scale - 1e-6) / scale;
    const budget = Math.max(0, Math.floor((budgetBytes / GIB) * scale + 1e-6) / scale);
    return [need.toFixed(digits), budget.toFixed(digits)] as const;
  };
  let [need, budget] = at(1);
  if (need === budget) [need, budget] = at(2);
  return `Needs ${need} GB ${kind}${peerSuffix} (${budget} GB budget) — pick a smaller model or another host`;
}

export function computeHostRamBudgetBytes(host: HostMemoryFacts | undefined): number {
  const totalRam = host?.totalRamBytes;
  if (typeof totalRam !== "number" || !Number.isFinite(totalRam) || totalRam <= 0) return 0;
  const total = Math.floor(totalRam);
  const reserved = host?.reservedRamBytes !== undefined && host.reservedRamBytes >= 0
    ? Math.floor(host.reservedRamBytes)
    : Math.max(MIN_RAM_RESERVE_BYTES, Math.floor(total * RAM_RESERVE_FRACTION));
  let staticCeiling = Math.max(0, total - reserved);
  // Unified memory is the GPU's memory, so the host cap also bounds it.
  if (host?.memoryKind === "unified") staticCeiling = Math.min(staticCeiling, cappedGpuBytes(total, host.maxVramPercent));
  if (typeof host?.availableRamBytes === "number" && Number.isFinite(host.availableRamBytes)) {
    const ownRam = Math.max(0, Math.floor(host.ownRamBytes ?? 0));
    const effectiveAvailable = Math.min(total, Math.max(0, Math.floor(host.availableRamBytes)) + ownRam);
    const liveCeiling = Math.max(0, effectiveAvailable - LIVE_RAM_HEADROOM_BYTES);
    return Math.max(0, Math.min(staticCeiling, liveCeiling));
  }
  return staticCeiling;
}

export function computeHostVramBudgetBytes(host: HostMemoryFacts | undefined): number {
  if (host?.memoryKind !== "dedicated") return 0;
  const totalVram = host.totalVramBytes;
  if (typeof totalVram !== "number" || !Number.isFinite(totalVram) || totalVram <= 0) return 0;
  const total = Math.floor(totalVram);
  const staticCeiling = Math.max(0, Math.min(cappedGpuBytes(total, host.maxVramPercent), total - VRAM_MARGIN_FLOOR_BYTES));
  if (typeof host.availableVramBytes === "number" && Number.isFinite(host.availableVramBytes)) {
    const ownVram = Math.max(0, Math.floor(host.ownVramBytes ?? 0));
    const effectiveAvailable = Math.min(total, Math.max(0, Math.floor(host.availableVramBytes)) + ownVram);
    const liveCeiling = Math.max(0, effectiveAvailable - LIVE_VRAM_HEADROOM_BYTES);
    return Math.max(0, Math.min(staticCeiling, liveCeiling));
  }
  return staticCeiling;
}

function normalizeModelCatalog(
  catalog: readonly LocalModelEnvelope[] | ReadonlyMap<string, LocalModelEnvelope> | undefined,
): Map<string, LocalModelEnvelope> {
  const map = new Map<string, LocalModelEnvelope>();
  if (!catalog) return map;
  if (catalog instanceof Map) {
    for (const [key, value] of catalog.entries()) map.set(key, value);
    return map;
  }
  for (const item of catalog as readonly LocalModelEnvelope[]) {
    map.set(item.modelId, item);
  }
  return map;
}

function isLocalModelReference(ref: HermesModelReference, catalog?: DeviceModelCatalog): boolean {
  if (ref.provider === "llamacpp" || ref.provider === "ollama" || ref.connectionId === "llamacpp" || ref.connectionId === "ollama") {
    return true;
  }
  const connection = catalog?.connections.find((entry) => entry.connectionId === ref.connectionId || entry.provider === ref.provider);
  return connection?.kind === "local";
}

function formatPeerList(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

/**
 * Evaluates whether the distinct local models assigned across active profiles on
 * one host fit simultaneously within that host's VRAM/RAM ceilings and safety
 * reserves, including secondary-server overhead when mixed llama.cpp forks coexist.
 */
export function evaluateHostLocalAllocation(
  host: HostMemoryFacts | DeviceLocalRuntimeProjection | undefined,
  localModelCatalog: readonly LocalModelEnvelope[] | ReadonlyMap<string, LocalModelEnvelope> | undefined,
  roleLocalModels: Readonly<Record<string, string | null | undefined>>,
  requirements: LocalAllocationRequirements = { minContextTokens: MIN_LOCAL_SERVED_CONTEXT_TOKENS },
): HostLocalAllocationEvaluation {
  const ramBudgetBytes = computeHostRamBudgetBytes(host);
  const vramBudgetBytes = computeHostVramBudgetBytes(host);
  const dedicated = host?.memoryKind === "dedicated";

  const distinctModels: string[] = [];
  const seen = new Set<string>();
  for (const modelId of Object.values(roleLocalModels)) {
    const trimmed = typeof modelId === "string" ? modelId.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    distinctModels.push(trimmed);
  }

  if (distinctModels.length === 0) {
    return {
      fitsSimultaneously: true,
      engineMode: "shared-router",
      distinctModels: [],
      runtimeRevisions: [],
      usedVramBytes: 0,
      vramBudgetBytes,
      usedRamBytes: 0,
      ramBudgetBytes,
      headroomBytes: dedicated ? Math.min(vramBudgetBytes, ramBudgetBytes) : ramBudgetBytes,
      blockers: [],
      reason: dedicated && vramBudgetBytes > 0
        ? `0.0 / ${formatMemoryGb(vramBudgetBytes)} VRAM allocated`
        : `0.0 / ${formatMemoryGb(ramBudgetBytes)} RAM allocated`,
    };
  }

  const blockers: LocalAllocationBlocker[] = [];
  if (host?.supported === false) blockers.push("runtime_unsupported");

  const catalogMap = normalizeModelCatalog(localModelCatalog);
  const revisions: string[] = [];
  const revisionSet = new Set<string>();
  let sumVram = 0;
  let sumRam = 0;

  for (const modelId of distinctModels) {
    const envelope = catalogMap.get(modelId);
    if (!envelope) {
      if (!blockers.includes("unknown_local_model_envelope")) blockers.push("unknown_local_model_envelope");
      continue;
    }
    if (envelope.servedContextTokens !== undefined && envelope.servedContextTokens < requirements.minContextTokens) {
      if (!blockers.includes("insufficient_context")) blockers.push("insufficient_context");
    }
    if (envelope.runtimeRevision && !revisionSet.has(envelope.runtimeRevision)) {
      revisionSet.add(envelope.runtimeRevision);
      revisions.push(envelope.runtimeRevision);
    }
    if (dedicated) {
      if (envelope.peakVramBytes === undefined || envelope.peakRamBytes === undefined) {
        if (!blockers.includes("unknown_local_model_envelope")) blockers.push("unknown_local_model_envelope");
        continue;
      }
      sumVram += envelope.peakVramBytes;
      sumRam += envelope.peakRamBytes;
    } else {
      const sharedNeed = Math.max(envelope.peakRamBytes ?? 0, envelope.peakVramBytes ?? 0);
      if (sharedNeed <= 0) {
        if (!blockers.includes("unknown_local_model_envelope")) blockers.push("unknown_local_model_envelope");
        continue;
      }
      sumRam += sharedNeed;
    }
  }

  const extraRuntimes = Math.max(0, revisions.length - 1);
  const engineMode: LocalEngineMode = extraRuntimes > 0 ? "paired-runtime" : "shared-router";
  const pairedVramOverhead = dedicated ? extraRuntimes * PAIRED_RUNTIME_OVERHEAD_VRAM_BYTES : 0;
  const pairedRamOverhead = extraRuntimes * PAIRED_RUNTIME_OVERHEAD_RAM_BYTES;
  const usedVramBytes = dedicated ? sumVram + pairedVramOverhead : 0;
  const usedRamBytes = sumRam + pairedRamOverhead;

  const vramHeadroom = dedicated ? vramBudgetBytes - usedVramBytes : Number.POSITIVE_INFINITY;
  const ramHeadroom = ramBudgetBytes - usedRamBytes;
  if (dedicated && usedVramBytes > vramBudgetBytes) blockers.push("insufficient_vram");
  if (usedRamBytes > ramBudgetBytes) blockers.push("insufficient_ram");

  const headroomBytes = dedicated ? Math.min(vramHeadroom, ramHeadroom) : ramHeadroom;
  const fitsSimultaneously = blockers.length === 0;

  let reason: string;
  if (blockers.includes("runtime_unsupported")) {
    reason = "Local inference runtime is not supported on this host";
  } else if (blockers.includes("insufficient_vram")) {
    reason = formatOverBudget(usedVramBytes, vramBudgetBytes, "VRAM");
  } else if (blockers.includes("insufficient_ram")) {
    reason = formatOverBudget(usedRamBytes, ramBudgetBytes, "RAM");
  } else if (blockers.includes("unknown_local_model_envelope")) {
    reason = "Missing verified memory envelope for one or more local models";
  } else if (blockers.includes("insufficient_context")) {
    reason = "One or more local models cannot serve the required " + requirements.minContextTokens / 1024 + "K context";
  } else if (dedicated) {
    reason = `${formatMemoryGb(usedVramBytes)} / ${formatMemoryGb(vramBudgetBytes)} VRAM${engineMode === "paired-runtime" ? " (paired engines)" : ""}`;
  } else {
    reason = `${formatMemoryGb(usedRamBytes)} / ${formatMemoryGb(ramBudgetBytes)} RAM${engineMode === "paired-runtime" ? " (paired engines)" : ""}`;
  }

  return {
    fitsSimultaneously,
    engineMode,
    distinctModels,
    runtimeRevisions: revisions,
    usedVramBytes,
    vramBudgetBytes,
    usedRamBytes,
    ramBudgetBytes,
    headroomBytes,
    blockers,
    reason,
  };
}

/**
 * Evaluates every candidate model on `targetHost` for `profileId`, disabling
 * any local model whose combined resident memory alongside other locally
 * assigned profiles on `targetHost` exceeds the host's simultaneous-fit budget.
 */
export function evaluateRoleModelOptions(
  profileId: string,
  targetHost: RoleTargetHostInput,
  hostCatalog: DeviceModelCatalog | undefined,
  allRoleAssignments: Readonly<Record<string, RoleModelAssignmentInput | undefined>>,
  requirements?: LocalAllocationRequirements,
): EvaluatedRoleModelOption[] {
  if (!hostCatalog) return [];
  const localRuntime = hostCatalog.localRuntime;
  const envelopes = localRuntime?.localModels ?? [];
  const envelopeById = normalizeModelCatalog(envelopes);
  const dedicated = localRuntime?.memoryKind === "dedicated";

  const otherLocalModels: Record<string, string> = {};
  const otherPeerLabels: string[] = [];
  for (const [otherProfileId, assignment] of Object.entries(allRoleAssignments)) {
    if (otherProfileId === profileId || !assignment) continue;
    if (assignment.deviceId !== targetHost.deviceId) continue;
    if (!isLocalModelReference(assignment.model, hostCatalog)) continue;
    otherLocalModels[otherProfileId] = assignment.model.model;
    const peerName = assignment.profileLabel?.trim() || otherProfileId;
    if (!otherPeerLabels.includes(peerName)) otherPeerLabels.push(peerName);
  }
  const peerSuffix = otherPeerLabels.length > 0 ? ` with ${formatPeerList(otherPeerLabels)}` : "";

  const results: EvaluatedRoleModelOption[] = [];
  const seenKeys = new Set<string>();

  const evaluateLocalOption = (
    reference: HermesModelReference,
    label: string,
    connectionName: string,
    ready: boolean,
    configured: boolean,
  ): EvaluatedRoleModelOption => {
    const envelope = envelopeById.get(reference.model);
    if (!envelope && !localRuntime) {
      return {
        reference,
        label,
        kind: "local",
        connectionName,
        ready,
        selectable: configured && ready,
        ...(configured && ready ? {} : { disabledReason: `${connectionName} model is not ready on ${targetHost.displayName ?? targetHost.deviceId}` }),
      };
    }

    const hypothetical: Record<string, string> = {
      ...otherLocalModels,
      [profileId]: reference.model,
    };
    // For local models without an envelope when localRuntime is present (e.g. Ollama tags
    // not covered by llama.cpp qualification envelopes), preserve normal readiness unless
    // localRuntime itself lists envelopes for llamacpp.
    const isManagedLlama = reference.provider === "llamacpp" || reference.connectionId === "llamacpp";
    if (!envelope && !isManagedLlama) {
      return {
        reference,
        label,
        kind: "local",
        connectionName,
        ready,
        selectable: configured && ready,
        ...(configured && ready ? {} : { disabledReason: `${connectionName} model is not ready on ${targetHost.displayName ?? targetHost.deviceId}` }),
      };
    }

    const allocation = evaluateHostLocalAllocation(localRuntime, envelopes, hypothetical, requirements);
    const modelMemoryBytes = envelope
      ? (dedicated ? envelope.peakVramBytes : Math.max(envelope.peakRamBytes ?? 0, envelope.peakVramBytes ?? 0))
      : undefined;

    if (!allocation.fitsSimultaneously) {
      let disabledReason = allocation.reason;
      if (allocation.blockers.includes("insufficient_vram")) {
        disabledReason = formatOverBudget(allocation.usedVramBytes, allocation.vramBudgetBytes, "VRAM", peerSuffix);
      } else if (allocation.blockers.includes("insufficient_ram")) {
        disabledReason = formatOverBudget(allocation.usedRamBytes, allocation.ramBudgetBytes, "RAM", peerSuffix);
      }
      return {
        reference,
        label,
        kind: "local",
        connectionName,
        ready,
        selectable: false,
        disabledReason,
        engineMode: allocation.engineMode,
        memoryBytes: modelMemoryBytes,
        staged: envelope?.staged,
        policy: envelope?.policy,
      };
    }

    const sharedWithOther = Object.values(otherLocalModels).includes(reference.model);
    const memoryLabel = modelMemoryBytes !== undefined
      ? `${formatMemoryGb(modelMemoryBytes)} ${dedicated ? "VRAM" : "RAM"}`
      : undefined;
    const badgeParts = [
      allocation.engineMode === "paired-runtime" ? "Paired engines" : sharedWithOther ? "Shared" : undefined,
      memoryLabel,
      envelope?.staged === false ? "Needs download" : undefined,
    ].filter(Boolean);

    return {
      reference,
      label,
      kind: "local",
      connectionName,
      ready,
      selectable: true,
      fitBadge: badgeParts.length > 0 ? badgeParts.join(" · ") : undefined,
      engineMode: allocation.engineMode,
      memoryBytes: modelMemoryBytes,
      staged: envelope?.staged,
      policy: envelope?.policy,
    };
  };

  // Order local connections first, then cloud connections.
  const orderedConnections = [...hostCatalog.connections].sort((a, b) =>
    a.kind === b.kind ? 0 : a.kind === "local" ? -1 : 1,
  );

  for (const connection of orderedConnections) {
    for (const model of connection.models) {
      const key = `${connection.connectionId}::${model.model}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const reference: HermesModelReference = {
        version: 1,
        provider: connection.provider,
        connectionId: connection.connectionId,
        model: model.model,
      };
      const envelope = connection.kind === "local" ? envelopeById.get(model.model) : undefined;
      const label = model.label ?? envelope?.label ?? model.model;
      if (connection.kind === "local") {
        results.push(evaluateLocalOption(reference, label, connection.name, model.ready, connection.configured));
      } else {
        const selectable = connection.configured && model.ready;
        results.push({
          reference,
          label,
          kind: "cloud",
          connectionName: connection.name,
          ready: model.ready,
          selectable,
          ...(selectable ? {} : { disabledReason: `${connection.name} is not configured on ${targetHost.displayName ?? targetHost.deviceId}` }),
        });
      }
    }
  }

  // Also include qualified llama.cpp local model envelopes even when not yet loaded/active in connections.
  if (localRuntime?.supported !== false && envelopes.length > 0) {
    const llamaConnection = hostCatalog.connections.find((entry) => entry.connectionId === "llamacpp" || entry.provider === "llamacpp");
    const connectionName = llamaConnection?.name ?? "Hermes built-in";
    for (const envelope of envelopes) {
      const key = `llamacpp::${envelope.modelId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const reference: HermesModelReference = {
        version: 1,
        provider: "llamacpp",
        connectionId: "llamacpp",
        model: envelope.modelId,
      };
      results.push(evaluateLocalOption(
        reference,
        envelope.label ?? envelope.modelId,
        connectionName,
        Boolean(envelope.staged && localRuntime?.running),
        Boolean(llamaConnection?.configured ?? localRuntime?.supported),
      ));
    }
  }

  return results;
}
