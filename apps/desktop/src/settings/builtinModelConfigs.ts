import { withComputerDefaultEntries, type ModelConfig, type ModelConfigEntry, type NativeReplicationStore } from "@assistant/core/conversation";

type Store = Pick<NativeReplicationStore, "modelConfigs" | "putModelConfig">;
type Local = Extract<ModelConfigEntry, { kind: "local" }>;

/** Use the actual installed artifact, including the Avatar llama.cpp GSQ build. */
function specialistModels(entries: readonly ModelConfigEntry[]): Local[] {
  const devices = new Set<string>();
  return entries.filter((entry): entry is Local => {
    if (entry.kind !== "local" || !/(?:^|\/)qwen4[-:]35b-a3b(?:[-:]|$)/i.test(entry.model) || devices.has(entry.deviceId)) return false;
    devices.add(entry.deviceId);
    return true;
  });
}

/**
 * Starts Performance from the Qwen4 models Default already names. Nothing is
 * written without one: the newest write wins on every device, so an empty
 * config from a computer that has not synced yet would erase the account's own.
 */
export async function seedBuiltinModelConfigs(store: Store): Promise<boolean> {
  const rows = await store.modelConfigs();
  const primary = rows.find(row => row.configId === "default");
  const performance = rows.find(row => row.configId === "performance");
  const entries = performance || primary?.kind !== "model_config_put" ? [] : specialistModels(primary.entries);
  if (!entries.length) return false;
  await store.putModelConfig({ configId: "performance", name: "Performance", entries });
  return true;
}

/**
 * Chat cannot start while Default is saved without entries, so this computer
 * adds its best installed model. A Default that is missing may only be waiting
 * for sync, and other configs may be empty on purpose; both are left alone.
 */
export async function refillEmptyDefault(store: Store, bestLocal: () => Promise<Local | null>): Promise<boolean> {
  const empty = async () => {
    const row = (await store.modelConfigs()).find(item => item.configId === "default");
    return row?.kind === "model_config_put" && !row.entries.length ? row : undefined;
  };
  if (!await empty()) return false;
  const entry = await bestLocal();
  // Reading the installed models takes a while; another device may have filled it meanwhile.
  const row = entry && await empty();
  if (!entry || !row) return false;
  await store.putModelConfig({ configId: "default", name: row.name, entries: [entry], ...(row.dynamic ? { dynamic: row.dynamic } : {}) });
  return true;
}

/** Auto setup owns this computer's recommendations. Other computers and explicit fallbacks survive. */
export async function saveComputerModels(store: Store, deviceId: string, locals: readonly Local[]): Promise<void> {
  const rows = await store.modelConfigs();
  const primary = rows.find(row => row.configId === "default");
  const previous = primary?.kind === "model_config_put" ? primary : undefined;
  const next = withComputerDefaultEntries(previous, deviceId, locals);
  const performance = rows.find(row => row.configId === "performance");
  const existing = performance?.kind === "model_config_put" ? performance : undefined;
  const recommended = specialistModels(next.entries);
  const additions = recommended.filter(candidate => !existing?.entries.some(entry =>
    entry.kind === "local" && entry.deviceId === candidate.deviceId && entry.engine === candidate.engine && entry.model === candidate.model));
  const entries = [...additions, ...existing?.entries ?? []];
  if (entries.length > 16 || locals.length + (previous?.entries.filter(entry =>
    entry.kind !== "local" || entry.deviceId !== deviceId).length ?? 0) > 16) {
    throw new Error("Model config is full. Remove an unused entry in Settings before running auto setup.");
  }
  await store.putModelConfig(next);
  if (!performance || (existing && additions.length)) {
    const config: ModelConfig = { configId: "performance", name: existing?.name ?? "Performance", entries };
    if (existing?.dynamic) config.dynamic = existing.dynamic;
    await store.putModelConfig(config);
  }
}
