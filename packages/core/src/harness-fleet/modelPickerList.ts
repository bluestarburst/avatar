import type { HermesModelReference } from "./assistantRoles.js";
import type { DeviceModelCatalog } from "./modelCatalog.js";

/** One model a picker could offer, before availability and curation rules apply. */
export interface ModelPickerCandidate {
  reference: HermesModelReference;
  label: string;
  /** Hermes connection display name, e.g. "Ollama" or "OpenRouter". */
  connectionName: string;
  kind: "local" | "cloud";
  /** Ready to answer now: configured, installed and runtime reachable, and (for settings) fit-gated. */
  available: boolean;
  /** Optional secondary text such as a fit badge. */
  detail?: string;
}

export interface ModelPickerProviderGroup {
  connectionId: string;
  provider: string;
  name: string;
  kind: "local" | "cloud";
  models: ModelPickerCandidate[];
}

export interface ModelPickerList {
  groups: ModelPickerProviderGroup[];
  /** Models left out because they cannot run right now (not installed, unconfigured, or do not fit). */
  hiddenUnavailable: number;
  /** Installed local tags outside the curated catalog, such as QA or test builds, left out by default. */
  hiddenOtherLocal: number;
}

export function modelPickerKey(reference: HermesModelReference): string {
  return JSON.stringify([reference.connectionId, reference.provider, reference.model]);
}

/** Picker candidates from one device's catalog: every model of every configured connection. */
export function catalogModelCandidates(catalog: DeviceModelCatalog | undefined): ModelPickerCandidate[] {
  return (catalog?.connections ?? []).flatMap((connection) => connection.models.map((model) => ({
    reference: { version: 1 as const, provider: connection.provider, model: model.model, connectionId: connection.connectionId },
    label: model.label ?? model.model,
    connectionName: connection.name,
    kind: connection.kind,
    available: connection.configured && model.ready,
  })));
}

/**
 * Raw Ollama tags carry no curated label. Assistant's curated models (and
 * their 64K context variants) are labeled by the host's catalog, so an
 * unlabeled Ollama tag is something installed outside Assistant.
 */
function isOtherLocalTag(candidate: ModelPickerCandidate): boolean {
  return candidate.kind === "local"
    && candidate.reference.provider === "ollama"
    && candidate.label.trim() === candidate.reference.model;
}

/**
 * The basic, navigable model list for a picker: only models that can run now,
 * grouped by provider connection with local providers first. Uncurated local
 * tags stay hidden unless pinned (selected or assigned) or explicitly shown.
 */
export function buildModelPickerList(
  candidates: readonly ModelPickerCandidate[],
  options: { pinned?: readonly (HermesModelReference | undefined)[]; showOtherLocal?: boolean } = {},
): ModelPickerList {
  const pinned = new Set(options.pinned?.flatMap((reference) => (reference ? [modelPickerKey(reference)] : [])));
  const seen = new Set<string>();
  const groups = new Map<string, ModelPickerProviderGroup>();
  let hiddenUnavailable = 0;
  let hiddenOtherLocal = 0;
  for (const candidate of candidates) {
    const key = modelPickerKey(candidate.reference);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!candidate.available) {
      hiddenUnavailable += 1;
      continue;
    }
    if (!options.showOtherLocal && !pinned.has(key) && isOtherLocalTag(candidate)) {
      hiddenOtherLocal += 1;
      continue;
    }
    const groupId = candidate.reference.connectionId;
    let group = groups.get(groupId);
    if (!group) {
      group = {
        connectionId: groupId,
        provider: candidate.reference.provider,
        name: candidate.connectionName,
        kind: candidate.kind,
        models: [],
      };
      groups.set(groupId, group);
    }
    group.models.push(candidate);
  }
  return {
    groups: [...groups.values()].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "local" ? -1 : 1)),
    hiddenUnavailable,
    hiddenOtherLocal,
  };
}
