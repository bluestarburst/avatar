/** What a local entry does when the GPU has too little free memory for it. */
export type WhenShort = "skip" | "slow";

/** One step in a model config, tried in order. */
export type ModelConfigEntry =
  | { kind: "cloud"; provider: string; model: string }
  | {
    kind: "local"; deviceId: string; engine: string; model: string;
    /** When this computer is short of GPU memory: skip to the next entry (default), or keep running, slower. */
    whenShort?: WhenShort;
  };

/** The speed and context a dynamic config never goes below on a model it picks. */
export interface DynamicFloors {
  /** Longest wait for the first token on a warm prompt, in milliseconds. */
  firstTokenMs: number;
  /** Smallest context window the engine must grant. */
  minContextTokens: number;
  /** Slowest acceptable decode speed. */
  minTokensPerSecond: number;
}

export const DEFAULT_DYNAMIC_FLOORS: DynamicFloors = Object.freeze({
  firstTokenMs: 2000,
  minContextTokens: 128 * 1024,
  minTokensPerSecond: 30,
});

/** A named, priority-ordered list of models. Shared by every device. */
export interface ModelConfig {
  configId: string;
  name: string;
  entries: ModelConfigEntry[];
  /**
   * Dynamic mode: each computer ranks its own installed curated models ahead of
   * `entries` and keeps the best one that fits free GPU memory and these floors.
   */
  dynamic?: DynamicFloors;
}

/** One model the route policy may pick, with what is known about it on this computer. */
export interface RouteCandidate<Entry> {
  entry: Entry;
  /**
   * GPU memory it needs on top of `freeBytes`. Unknown counts as fitting. A
   * loaded model already holds its memory, so its need is 0 or less.
   */
  needBytes?: number;
  whenShort?: WhenShort;
  /** Measured or observed on this computer; unknown values pass the floors. */
  performance?: { firstTokenMs?: number; tokensPerSecond?: number; contextTokens?: number };
}

export interface RoutePolicyInput<Entry> {
  /** Reachable candidates in priority order. */
  candidates: readonly RouteCandidate<Entry>[];
  /** Free GPU memory after the live headroom. Unknown skips fit checks. */
  freeBytes?: number;
  /** Set for dynamic configs. */
  floors?: DynamicFloors;
  /** The candidate this profile runs now and when it started. */
  current?: { index: number; sinceMs: number };
  nowMs: number;
  /** Extra free memory a bigger model needs before the policy switches up. */
  upgradeHeadroomBytes?: number;
  /** How long a pick is kept before the policy switches up or leaves it for speed. */
  minDwellMs?: number;
}

export interface RouteDecision {
  index: number;
  /** fits; slow: runs with spilled weights by choice; floor: the best model below the floors that fits; last: nothing fits; held: kept to avoid switching too often. */
  reason: "fits" | "slow" | "floor" | "last" | "held";
}

export const UPGRADE_HEADROOM_BYTES = 1.5 * 1024 ** 3;
export const MIN_ROUTE_DWELL_MS = 3 * 60_000;

/**
 * Picks the model a profile runs on this computer from free GPU memory.
 * A fixed config takes the first candidate that fits, or that runs slowly by
 * choice. A dynamic config takes the first that fits and meets the floors,
 * else the first that fits, else the last. Switching up waits for headroom
 * and a minimum dwell; switching down because memory ran out is immediate.
 */
export function chooseRoute<Entry>(input: RoutePolicyInput<Entry>): RouteDecision | null {
  const { candidates, freeBytes, floors } = input;
  if (!candidates.length) return null;
  const fits = (candidate: RouteCandidate<Entry>, headroom = 0) =>
    candidate.needBytes === undefined || freeBytes === undefined || candidate.needBytes + headroom <= freeBytes;
  const meets = (candidate: RouteCandidate<Entry>) => {
    if (!floors) return true;
    const performance = candidate.performance ?? {};
    return (performance.firstTokenMs === undefined || performance.firstTokenMs <= floors.firstTokenMs)
      && (performance.contextTokens === undefined || performance.contextTokens >= floors.minContextTokens)
      && (performance.tokensPerSecond === undefined || performance.tokensPerSecond >= floors.minTokensPerSecond);
  };
  const first = (test: (candidate: RouteCandidate<Entry>) => boolean) => candidates.findIndex(test);
  let decision: RouteDecision;
  if (floors) {
    const best = first(candidate => fits(candidate) && meets(candidate));
    const fitting = first(candidate => fits(candidate));
    decision = best >= 0 ? { index: best, reason: "fits" } : fitting >= 0 ? { index: fitting, reason: "floor" } : { index: candidates.length - 1, reason: "last" };
  } else {
    const index = first(candidate => fits(candidate) || candidate.whenShort === "slow");
    decision = index < 0 ? { index: candidates.length - 1, reason: "last" }
      : { index, reason: fits(candidates[index]!) ? "fits" : "slow" };
  }
  const current = input.current;
  if (!current || current.index === decision.index || current.index >= candidates.length) return decision;
  const settled = input.nowMs - current.sinceMs >= (input.minDwellMs ?? MIN_ROUTE_DWELL_MS);
  const held: RouteDecision = { index: current.index, reason: "held" };
  const headroom = input.upgradeHeadroomBytes ?? UPGRADE_HEADROOM_BYTES;
  // Switching up costs a full model load: only with headroom, and not right after the last switch.
  if (decision.index < current.index) {
    return settled && fits(candidates[decision.index]!, headroom) ? decision : held;
  }
  // Switching down: at once when the current model no longer fits; for speed only after it settled.
  const now = candidates[current.index]!;
  const stillRuns = fits(now) || (!floors && now.whenShort === "slow");
  if (!stillRuns) return decision;
  return settled ? decision : held;
}

/** The first entry the caller can reach. Null when none can. */
export function firstReachable(config: { entries: readonly ModelConfigEntry[] }, reachable: (entry: ModelConfigEntry) => boolean): ModelConfigEntry | null {
  return config.entries.find(reachable) ?? null;
}

/** What a reply shows for the entry that produced it. */
export function routeLabel(entry: ModelConfigEntry, deviceName?: string): string {
  return entry.kind === "cloud"
    ? `${entry.provider} · ${entry.model}`
    : `${deviceName || entry.deviceId} · ${entry.engine} · ${entry.model}`;
}

/**
 * The Default config after one computer's local auto setup. Its new models
 * replace only its own entries; other computers' entries and cloud entries stay,
 * because the config is shared and each computer runs only its own entries.
 */
export function withComputerDefaultEntries(
  existing: ModelConfig | undefined,
  deviceId: string,
  locals: readonly Extract<ModelConfigEntry, { kind: "local" }>[],
): ModelConfig {
  const kept = (existing?.entries ?? []).filter(entry => entry.kind !== "local" || entry.deviceId !== deviceId);
  return {
    configId: "default",
    name: existing?.name ?? "Default",
    entries: [...locals, ...kept].slice(0, 16),
    dynamic: existing?.dynamic ?? DEFAULT_DYNAMIC_FLOORS,
  };
}

/** The one config a new account starts with. Callers pass the best local model they can see. */
export function defaultModelConfig(input: {
  locals?: readonly Extract<ModelConfigEntry, { kind: "local" }>[];
  clouds?: readonly Extract<ModelConfigEntry, { kind: "cloud" }>[];
} = {}): ModelConfig {
  return { configId: "default", name: "Default", entries: [...(input.locals ?? []), ...(input.clouds ?? [])].slice(0, 16) };
}
