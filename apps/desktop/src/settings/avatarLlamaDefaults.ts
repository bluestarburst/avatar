import type { LocalModelDefaultOverride } from "@assistant/core/harness-fleet";

/** Per-hardware-tier Avatar llama.cpp launch overrides the person saved. */
export const AVATAR_LLAMA_DEFAULTS_KEY = "assistant.desktop.avatar-llama-defaults.v1";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function parseOverride(value: unknown): LocalModelDefaultOverride | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const next: LocalModelDefaultOverride = {};
  if (typeof row.contextTokens === "number" && Number.isFinite(row.contextTokens) && row.contextTokens > 0) {
    next.contextTokens = Math.floor(row.contextTokens);
  }
  if (row.kvCacheType === "q8_0" || row.kvCacheType === "q4_0") next.kvCacheType = row.kvCacheType;
  if (row.draftMode === "auto" || row.draftMode === "off") next.draftMode = row.draftMode;
  if (typeof row.draftTokens === "number" && Number.isFinite(row.draftTokens) && row.draftTokens > 0) {
    next.draftTokens = Math.min(8, Math.max(1, Math.floor(row.draftTokens)));
  }
  return Object.keys(next).length ? next : undefined;
}

function readAll(store: StorageLike | null): Record<string, LocalModelDefaultOverride> {
  if (!store) return {};
  try {
    const raw = store.getItem(AVATAR_LLAMA_DEFAULTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, LocalModelDefaultOverride> = {};
    for (const [tier, value] of Object.entries(parsed as Record<string, unknown>)) {
      const override = parseOverride(value);
      if (override && tier.trim()) out[tier.slice(0, 40)] = override;
    }
    return out;
  } catch {
    return {};
  }
}

/** The explicit override saved for a hardware tier, if any. */
export function readAvatarLlamaDefault(
  tier: string,
  store: StorageLike | null = storage(),
): LocalModelDefaultOverride | undefined {
  return readAll(store)[tier];
}

/**
 * Persist an explicit override for a hardware tier. Passing `null` clears it so
 * the built-in recommendation returns. Other tiers stay untouched.
 */
export function writeAvatarLlamaDefault(
  tier: string,
  override: LocalModelDefaultOverride | null,
  store: StorageLike | null = storage(),
): LocalModelDefaultOverride | undefined {
  const all = readAll(store);
  const key = tier.slice(0, 40);
  if (!override) delete all[key];
  else {
    const cleaned = parseOverride(override);
    if (!cleaned) delete all[key];
    else all[key] = cleaned;
  }
  try {
    if (Object.keys(all).length === 0) store?.removeItem(AVATAR_LLAMA_DEFAULTS_KEY);
    else store?.setItem(AVATAR_LLAMA_DEFAULTS_KEY, JSON.stringify(all));
  } catch { /* storage is optional */ }
  return all[key];
}
