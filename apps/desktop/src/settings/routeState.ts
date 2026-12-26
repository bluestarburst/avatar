import type { ModelConfigEntry } from "@assistant/core/conversation";

/**
 * What this computer has seen of each profile's model route since the app
 * started: the entry it runs now, the speed of recent replies per model, and
 * what each Hermes llama.cpp model took from GPU memory while it was loaded.
 * Nothing here is replicated or saved; a restart starts with a fresh pick.
 */
type Observed = { tokensPerSecond: number[]; firstTokenMs: number[]; lastTurnMs?: number };

const SAMPLES = 5;
/** The shortest idle time after which an engine unloads a model (Ollama). A reply after that may include loading it. */
const IDLE_RELEASE_MS = 10 * 60_000;
const routes = new Map<string, { key: string; sinceMs: number; model?: string }>();
const observed = new Map<string, Observed>();
/** GPU memory a model took while loaded: the drop in free memory when it alone loaded, or the rise when it alone unloaded. */
const footprints = new Map<string, number>();
/** Models a profile switched to before their footprint was known. Each gets that one try. */
const tried = new Set<string>();
/** The context window Hermes last granted each model it loaded. */
const granted = new Map<string, number>();
/** The previous memory reading, and what was free right after the loaded models last changed. */
let lastSample: { loaded: Set<string>; freeBytes: number } | undefined;
let settledFreeBytes: number | undefined;

export function routeKey(entry: ModelConfigEntry): string {
  return entry.kind === "cloud" ? `cloud:${entry.provider}:${entry.model}` : `local:${entry.deviceId}:${entry.engine}:${entry.model}`;
}

const modelKey = (engine: string, model: string) => `${engine}:${model}`;

export function currentRoute(profileId: string): { key: string; sinceMs: number } | undefined {
  return routes.get(profileId);
}

/** The user changed which models chats use: the next message picks again without waiting. */
export function forgetRoutes(): void {
  routes.clear();
}

/** The profile now runs `entry`; its dwell clock restarts only when the entry changes. */
export function recordRoute(profileId: string, entry: ModelConfigEntry, nowMs = Date.now()): void {
  const key = routeKey(entry);
  const previous = routes.get(profileId);
  if (previous?.key === key) return;
  const model = entry.kind === "local" ? modelKey(entry.engine, entry.model) : undefined;
  // A switch, not the first pick since start: an unmeasured model has now had its try.
  if (previous && model && !footprints.has(model)) tried.add(model);
  routes.set(profileId, { key, sinceMs: nowMs, ...(model ? { model } : {}) });
}

/**
 * Records one reading of free GPU memory and the models Hermes reports loaded.
 * When exactly one model loaded or unloaded since the last reading, the change
 * in free memory is that model's footprint.
 */
export function observeMemory(sample: {
  freeBytes?: number;
  models: ReadonlyArray<{ engine: string; model: string; loaded: boolean; grantedContextTokens?: number }>;
}): void {
  for (const row of sample.models) {
    if (row.loaded && row.grantedContextTokens) granted.set(modelKey(row.engine, row.model), row.grantedContextTokens);
  }
  if (sample.freeBytes === undefined) return;
  const loaded = new Set(sample.models.filter(row => row.loaded).map(row => modelKey(row.engine, row.model)));
  const previous = lastSample;
  lastSample = { loaded, freeBytes: sample.freeBytes };
  if (!previous) {
    settledFreeBytes = sample.freeBytes;
    return;
  }
  const added = [...loaded].filter(model => !previous.loaded.has(model));
  const removed = [...previous.loaded].filter(model => !loaded.has(model));
  if (!added.length && !removed.length) return;
  settledFreeBytes = sample.freeBytes;
  if (added.length + removed.length !== 1) return;
  const footprint = added.length ? previous.freeBytes - sample.freeBytes : sample.freeBytes - previous.freeBytes;
  // Another program moving memory in the same interval can hide the change; keep the last good reading.
  if (footprint > 0) footprints.set((added[0] ?? removed[0])!, footprint);
}

/** What a model took from GPU memory while loaded, when one load or unload was seen on its own. */
export function observedFootprint(engine: string, model: string): number | undefined {
  return footprints.get(modelKey(engine, model));
}

/** A profile switched to this model before its footprint was known. */
export function triedWithoutFootprint(engine: string, model: string): boolean {
  const key = modelKey(engine, model);
  return tried.has(key) && !footprints.has(key);
}

/** Free memory right after the set of loaded models last changed. */
export function freeAfterLoad(): number | undefined {
  return settledFreeBytes;
}

/**
 * Records a finished reply's speed against the model the profile ran. Hermes
 * times a whole turn, tool calls included, so one turn can only understate
 * the engine: the policy reads the best of the last few turns. The first-token
 * time of the first reply after an idle spell is left out: an idle model may
 * have been unloaded, and loading it again says nothing about its speed.
 */
export function observeTurn(profileId: string, metrics: { tokensPerSecond?: number; durationMs?: number; decodeDurationMs?: number } | undefined, nowMs = Date.now()): void {
  const model = routes.get(profileId)?.model;
  if (!model || !metrics || metrics.decodeDurationMs === undefined) return;
  const row = observed.get(model) ?? { tokensPerSecond: [], firstTokenMs: [] };
  if (typeof metrics.tokensPerSecond === "number" && metrics.tokensPerSecond > 0) {
    row.tokensPerSecond = [...row.tokensPerSecond, metrics.tokensPerSecond].slice(-SAMPLES);
  }
  const warm = row.lastTurnMs !== undefined && nowMs - (metrics.durationMs ?? 0) - row.lastTurnMs < IDLE_RELEASE_MS;
  row.lastTurnMs = nowMs;
  if (warm && typeof metrics.durationMs === "number" && metrics.durationMs >= metrics.decodeDurationMs) {
    row.firstTokenMs = [...row.firstTokenMs, metrics.durationMs - metrics.decodeDurationMs].slice(-SAMPLES);
  }
  observed.set(model, row);
}

/** Best recent speed, warm first-token time and last granted window for a model, when it has run here. */
export function observedPerformance(engine: string, model: string): { tokensPerSecond?: number; firstTokenMs?: number; contextTokens?: number } {
  const row = observed.get(modelKey(engine, model));
  const context = granted.get(modelKey(engine, model));
  return {
    ...(row?.tokensPerSecond.length ? { tokensPerSecond: Math.max(...row.tokensPerSecond) } : {}),
    ...(row?.firstTokenMs.length ? { firstTokenMs: Math.min(...row.firstTokenMs) } : {}),
    ...(context ? { contextTokens: context } : {}),
  };
}

export function resetRouteStateForTests(): void {
  routes.clear();
  observed.clear();
  footprints.clear();
  tried.clear();
  granted.clear();
  lastSample = undefined;
  settledFreeBytes = undefined;
}
