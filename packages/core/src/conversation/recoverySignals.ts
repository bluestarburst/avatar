import type { DynamicFloors } from "./modelConfigs.js";
import { DEFAULT_DYNAMIC_FLOORS } from "./modelConfigs.js";

/** One Hermes compression provenance sample. */
export interface CompactionSample {
  atMs: number;
  /** Hermes compressionDepth when present; otherwise treat as +1 each event. */
  depth?: number | null;
}

/** One finished-turn speed sample for stall detection. */
export interface TurnSpeedSample {
  firstTokenMs?: number;
  tokensPerSecond?: number;
}

export const COMPACTION_CHURN_WINDOW_MS = 10 * 60_000;
export const COMPACTION_CHURN_MIN_EVENTS = 3;
export const STALL_SAMPLE_STREAK = 3;

/**
 * True when Hermes keeps compressing the same conversation without settling:
 * several compressions in a short window with depth that only grows.
 * Avatar should switch down (or stop retrying the same oversized window)
 * instead of compacting forever.
 */
export function compactionIsChurning(
  history: readonly CompactionSample[],
  nowMs: number,
  options: { windowMs?: number; minEvents?: number } = {},
): boolean {
  const windowMs = options.windowMs ?? COMPACTION_CHURN_WINDOW_MS;
  const minEvents = options.minEvents ?? COMPACTION_CHURN_MIN_EVENTS;
  const recent = history.filter(sample => nowMs - sample.atMs <= windowMs).sort((a, b) => a.atMs - b.atMs);
  if (recent.length < minEvents) return false;
  let previous = -1;
  for (const sample of recent) {
    const depth = typeof sample.depth === "number" ? sample.depth : previous + 1;
    if (depth < previous) return false;
    previous = depth;
  }
  return true;
}

/**
 * True when the last few warm replies all miss Avatar's Dynamic floors.
 * That is a stall signal even if the model still fits in GPU memory.
 */
export function turnSpeedIsStalled(
  samples: readonly TurnSpeedSample[],
  floors: DynamicFloors = DEFAULT_DYNAMIC_FLOORS,
  streak = STALL_SAMPLE_STREAK,
): boolean {
  if (samples.length < streak) return false;
  return samples.slice(-streak).every(sample => {
    const slowToken = sample.firstTokenMs !== undefined && sample.firstTokenMs > floors.firstTokenMs;
    const slowDecode = sample.tokensPerSecond !== undefined && sample.tokensPerSecond < floors.minTokensPerSecond;
    return slowToken || slowDecode;
  });
}

/**
 * Best-of-N summary matching Avatar's desktop routeState: Hermes turn timings
 * can only understate speed, so the policy keeps the best recent sample.
 */
export function bestOfRecentSpeeds(samples: readonly TurnSpeedSample[]): TurnSpeedSample {
  const tokens = samples.map(sample => sample.tokensPerSecond).filter((value): value is number => typeof value === "number" && value > 0);
  const first = samples.map(sample => sample.firstTokenMs).filter((value): value is number => typeof value === "number" && value >= 0);
  return {
    ...(tokens.length ? { tokensPerSecond: Math.max(...tokens) } : {}),
    ...(first.length ? { firstTokenMs: Math.min(...first) } : {}),
  };
}
