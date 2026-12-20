import { defaultModelConfig, withComputerDefaultEntries, type ModelConfig, type ModelConfigEntry, type NativeReplicationStore } from "@assistant/core/conversation";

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

/** Never infer a cloud fallback or recreate an explicitly removed config. */
export async function seedBuiltinModelConfigs(store: Store): Promise<boolean> {
  const rows = await store.modelConfigs();
  const primary = rows.find(row => row.configId === "default");
  const performance = rows.find(row => row.configId === "performance");
  let changed = false;
  if (!primary) {
    await store.putModelConfig(defaultModelConfig());
    changed = true;
  }
  if (!performance) {
    const entries = specialistModels(primary?.kind === "model_config_put" ? primary.entries : []);
    await store.putModelConfig({ configId: "performance", name: "Performance", entries });
    changed = true;
  }
  return changed;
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
