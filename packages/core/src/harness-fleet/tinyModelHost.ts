import type { HermesModelReference } from "./assistantRoles.js";
import {
  evaluateHostLocalAllocation,
  evaluateRoleModelOptions,
  type EvaluatedRoleModelOption,
  type RoleModelAssignmentInput,
  type RoleTargetHostInput,
} from "./dualLocalFit.js";
import { deviceModelCatalogSchema, type DeviceModelCatalog, type LocalModelEnvelope } from "./modelCatalog.js";
import { profileAllowsToollessPrimary } from "./targetRouting.js";
import { TINY_MODEL_CONNECTION_ID, TINY_MODEL_PROVIDER, isTinyModelReference, tinyModelReference } from "./tinyModelReference.js";

/**
 * A controller (phone) may run ONE small, tool-less text model. It never runs
 * Hermes, tools, an agent loop, or a tool registry, and it never accepts work
 * from another device. Capable work stays on a desktop host.
 *
 * The served context is small (4K); the desktop 64K floor does not apply.
 */
export const TINY_MODEL_CONTEXT_TOKENS = 4_096;

export type TinyModelQualification = "qualified" | "wiring-test-only" | "unqualified";

/** Nonsecret status reported by the native `local-llm` plugin. */
export interface TinyModelNativeStatus {
  model: {
    id: string;
    label: string;
    bytes: number;
    sha256: string;
    runtimeRevision: string;
    contextTokens: number;
    estimatedPeakBytes: number;
  };
  qualification: TinyModelQualification;
  reason?: string | null;
  simulator: boolean;
  runtimeSupported: boolean;
  hardwareClass: string;
  totalRamBytes: number;
  availableRamBytes: number;
  installed: boolean;
  loaded: boolean;
}

/** Routing capability flag for a device that can answer with its own tool-less model. */
export interface TinyModelHostCapability {
  toolless: true;
  model: HermesModelReference;
  label: string;
  qualification: TinyModelQualification;
  /** Qualified (or a debug wiring run), runtime supported, fits memory, and installed. */
  selectable: boolean;
  installed: boolean;
  reason?: string;
  /** How notices refer to the device, e.g. "this iPhone". */
  deviceLabel: string;
}

export interface TinyModelGateOptions {
  deviceLabel: string;
  /** True only for a debug build launched with the simulator wiring override. */
  acceptWiringTestOnly: boolean;
}

function envelopeFor(status: TinyModelNativeStatus): LocalModelEnvelope {
  return {
    modelId: status.model.id,
    label: status.model.label,
    runtimeRevision: status.model.runtimeRevision,
    servedContextTokens: status.model.contextTokens,
    peakRamBytes: status.model.estimatedPeakBytes,
    staged: status.installed,
    policy: "manual",
  };
}

function hostFacts(status: TinyModelNativeStatus) {
  return {
    supported: status.runtimeSupported,
    memoryKind: "unified" as const,
    totalRamBytes: status.totalRamBytes,
    availableRamBytes: status.availableRamBytes,
  };
}

/**
 * Fail-closed gate. The model is usable only with a reviewed qualification
 * receipt for this device class, or in a debug wiring run the caller has
 * explicitly accepted. A simulator can never be qualified.
 */
export function evaluateTinyModelHost(status: TinyModelNativeStatus | undefined, options: TinyModelGateOptions): TinyModelHostCapability | undefined {
  if (!status) return undefined;
  const base = {
    toolless: true as const,
    model: tinyModelReference(status.model.id),
    label: status.model.label,
    installed: status.installed,
    deviceLabel: options.deviceLabel,
  };
  const blocked = (qualification: TinyModelQualification, reason: string): TinyModelHostCapability =>
    ({ ...base, qualification, selectable: false, reason });
  const notQualified = `Not qualified on ${options.deviceLabel} yet — replies go to your desktop.`;
  if (!status.runtimeSupported) return blocked("unqualified", status.reason ?? `On-device replies are unavailable on ${options.deviceLabel}.`);
  if (status.qualification === "unqualified") return blocked("unqualified", notQualified);
  if (status.qualification === "qualified" && status.simulator) return blocked("unqualified", notQualified);
  if (status.qualification === "wiring-test-only" && !(options.acceptWiringTestOnly && status.simulator)) {
    return blocked("unqualified", notQualified);
  }
  const fit = evaluateHostLocalAllocation(hostFacts(status), [envelopeFor(status)], { tiny: status.model.id },
    { minContextTokens: TINY_MODEL_CONTEXT_TOKENS });
  if (!fit.fitsSimultaneously) return blocked(status.qualification, fit.reason);
  if (!status.installed) return { ...base, qualification: status.qualification, selectable: false, reason: "Download the on-device model first." };
  return { ...base, qualification: status.qualification, selectable: true };
}

/** A catalog projection of the phone's single tool-less model, for PR #111's option evaluators. */
export function tinyModelHostCatalog(deviceId: string, status: TinyModelNativeStatus, capability: TinyModelHostCapability): DeviceModelCatalog {
  return deviceModelCatalogSchema.parse({
    version: 1,
    deviceId,
    connections: [{
      connectionId: TINY_MODEL_CONNECTION_ID,
      provider: TINY_MODEL_PROVIDER,
      name: "On-device (no tools)",
      kind: "local",
      configured: capability.selectable,
      models: [{ model: status.model.id, ready: capability.selectable, label: status.model.label }],
    }],
    localRuntime: {
      supported: status.runtimeSupported,
      running: status.loaded,
      mode: "manual",
      autoStatus: status.runtimeSupported ? (capability.selectable ? "ready" : "eligible") : "unsupported",
      backend: "metal",
      engineTag: status.model.runtimeRevision,
      memoryKind: "unified",
      totalRamBytes: status.totalRamBytes,
      availableRamBytes: status.availableRamBytes,
      localModels: [envelopeFor(status)],
      ...(capability.reason ? { reason: capability.reason.slice(0, 512) } : {}),
    },
  });
}

/**
 * Picker options for the phone's tool-less model as a profile's primary or
 * backup. Reuses the shared fit evaluator with the phone's 4K context floor,
 * then applies the qualification gate and the tool-less primary policy.
 */
export function evaluateTinyModelHostOptions(
  profileId: string,
  slot: "primary" | "backup",
  host: RoleTargetHostInput,
  status: TinyModelNativeStatus | undefined,
  capability: TinyModelHostCapability | undefined,
  assignments: Readonly<Record<string, RoleModelAssignmentInput | undefined>>,
): EvaluatedRoleModelOption[] {
  if (!status || !capability) return [];
  const catalog = tinyModelHostCatalog(host.deviceId, status, capability);
  // The shared evaluator also lists every local envelope as a llama.cpp
  // option. On a phone that would be a second row for the same model with a
  // non-tiny reference, which the dispatcher refuses to run. Keep only the
  // tool-less model's own reference.
  return evaluateRoleModelOptions(profileId, host, catalog, assignments, { minContextTokens: TINY_MODEL_CONTEXT_TOKENS })
    .filter((option) => isTinyModelReference(option.reference))
    .map((option) => {
      const label = `${option.label} · no tools`;
      if (slot === "primary" && !profileAllowsToollessPrimary(profileId)) {
        return { ...option, label, selectable: false, disabledReason: "This profile needs Hermes tools. Choose a desktop host." };
      }
      if (!capability.selectable) {
        return { ...option, label, selectable: false, disabledReason: capability.reason ?? option.disabledReason };
      }
      return { ...option, label };
    });
}
