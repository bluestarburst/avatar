import { chooseRoute, profileModelConfigId, routeLabel, type ModelConfig, type ModelConfigEntry, type NativeReplicationStore, type RouteCandidate } from "@assistant/core/conversation";
import { queueProfileWrite } from "./profileWriteQueue.js";
import { currentRoute, recordRoute, routeKey } from "./routeState.js";

type LocalEntry = Extract<ModelConfigEntry, { kind: "local" }>;

/** What this computer knows about GPU memory and model speed when it picks a route. */
export interface RouteMemory {
  /** GPU memory local models may still take, after the live headroom. Undefined skips fit checks. */
  freeBytes(): number | undefined;
  /** GPU memory a model needs on top of `freeBytes()`: what it took when last loaded, at most 0 while it is loaded, undefined when unknown. */
  needBytes(entry: LocalEntry): number | undefined;
  performance(entry: LocalEntry): NonNullable<RouteCandidate<ModelConfigEntry>["performance"]>;
  /** Dynamic configs: this computer's installed curated models, best first. */
  dynamicEntries?(): LocalEntry[] | Promise<LocalEntry[]>;
}

export class ModelRouteUnavailableError extends Error {
  /** `onlineOnly`: background work whose only choices are paid online services. */
  constructor(readonly onlineOnly = false) {
    super("None of this profile’s configured models is available on this computer. Install a model here or update the profile’s model config in Settings.");
  }
}

export async function readProfileModelConfig(store: Pick<NativeReplicationStore, "modelConfigs">, configId: string): Promise<ModelConfig | undefined> {
  const configs = await store.modelConfigs();
  const config = configs.find(row => row.kind === "model_config_put" && row.configId === configId);
  return config?.kind === "model_config_put" ? config : undefined;
}

/** Point the profile at the first config entry this device can run, and name that route. */
export async function applyModelRoute(input: Parameters<typeof resolveModelRoute>[0] & {
  configure(profileId: string, entry: ModelConfigEntry): Promise<void>;
  deviceName?(deviceId: string): string | undefined;
  /** A copy of a local Ollama model that stays within the profile's and the computer's GPU memory caps. */
  capLocal?(model: string, maxVramGb?: number): Promise<string>;
}): Promise<string | null> {
  const route = await resolveModelRoute(input);
  if (!route) return null;
  let { entry: configured } = route;
  // The host answers without calling Ollama when the server already enforces the computer's cap.
  if (configured.kind === "local" && configured.engine === "ollama" && input.capLocal) {
    configured = { ...configured, model: await input.capLocal(configured.model, route.maxVramGb) };
  }
  await input.configure(route.profileId, configured);
  const { source: entry } = route;
  recordRoute(route.profileId, entry, input.nowMs);
  return routeLabel(entry, entry.kind === "local" ? input.deviceName?.(entry.deviceId) : undefined);
}

/** Resolve a saved route without changing the Hermes profile. */
export async function resolveModelRoute(input: {
  store: Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">;
  conversationId: string;
  resolveLocal(entry: LocalEntry): string | undefined | Promise<string | undefined>;
  canUseCloud?(entry: Extract<ModelConfigEntry, { kind: "cloud" }>): boolean | Promise<boolean>;
  /** Without it the first reachable entry wins, as when nothing is known about GPU memory. */
  memory?: RouteMemory;
  /** Dynamic configs without memory facts, as when only checking that a route exists. */
  dynamicEntries?(): LocalEntry[] | Promise<LocalEntry[]>;
  /** This computer's best installed chat model, or null when it has none or runs another computer's. */
  ownModel?(): LocalEntry | null | Promise<LocalEntry | null>;
  nowMs?: number;
}): Promise<{ profileId: string; entry: ModelConfigEntry; source: ModelConfigEntry; maxVramGb?: number } | undefined> {
  const profileId = input.conversationId.split(":task:")[0] || input.conversationId;
  const templates = await input.store.profileTemplates();
  const template = templates.find(row => row.kind === "profile_template_put" && row.template.templateId === profileId);
  const configId = profileModelConfigId(profileId, template?.kind === "profile_template_put" ? template.template : undefined);
  const maxVramGb = template?.kind === "profile_template_put" && typeof template.template.maxVramGb === "number"
    ? { maxVramGb: template.template.maxVramGb } : {};
  // The shared config is the user's choice for chats. Background work never spends money through it.
  const localOnly = template?.kind === "profile_template_put" && Boolean(template.template.background) && configId === "default";
  if (!configId) throw new ModelRouteUnavailableError();
  const config = await readProfileModelConfig(input.store, configId);
  if (!config && configId !== "default") throw new ModelRouteUnavailableError();
  if (!config) return undefined;
  const memory = input.memory;
  const dynamicEntries = memory?.dynamicEntries?.bind(memory) ?? input.dynamicEntries;
  const listed = configId !== "performance" && config.dynamic && dynamicEntries ? [...await dynamicEntries(), ...config.entries] : config.entries;
  const reachable: Array<{ source: ModelConfigEntry; entry: ModelConfigEntry }> = [];
  const seen = new Set<string>();
  for (const source of listed) {
    if (seen.has(routeKey(source))) continue;
    seen.add(routeKey(source));
    if (source.kind === "local") {
      const model = await input.resolveLocal(source);
      if (model) reachable.push({ source, entry: { ...source, model } });
    } else if (!localOnly && (!input.canUseCloud || await input.canUseCloud(source))) {
      reachable.push({ source, entry: source });
    }
    // Without memory facts there is nothing to weigh: the first reachable entry wins.
    if (!memory && reachable.length) break;
  }
  // Default is shared by the account. When it names only other computers, for example on one
  // that just joined, it says nothing about this one: chats here run its own model. Nothing is
  // saved, because the newest write of a config replaces it on every device.
  if (!reachable.length && configId === "default" && input.ownModel) {
    const own = await input.ownModel();
    if (own && config.entries.every(entry => entry.kind === "local" && entry.deviceId !== own.deviceId)) {
      reachable.push({ source: own, entry: own });
    }
  }
  if (!reachable.length) throw new ModelRouteUnavailableError(localOnly && !listed.some(entry => entry.kind === "local"));
  if (!memory) return { profileId, ...reachable[0]!, ...maxVramGb };
  const now = currentRoute(profileId);
  const currentIndex = now ? reachable.findIndex(row => routeKey(row.source) === now.key) : -1;
  const decision = chooseRoute<ModelConfigEntry>({
    candidates: reachable.map(({ entry }): RouteCandidate<ModelConfigEntry> => {
      // An online model takes no GPU memory, so a full GPU never delays switching to it.
      if (entry.kind === "cloud") return { entry, needBytes: Number.NEGATIVE_INFINITY };
      const needBytes = memory.needBytes(entry);
      return {
        entry,
        ...(needBytes === undefined ? {} : { needBytes }),
        ...(entry.whenShort ? { whenShort: entry.whenShort } : {}),
        performance: memory.performance(entry),
      };
    }),
    freeBytes: memory.freeBytes(),
    ...(config.dynamic ? { floors: config.dynamic } : {}),
    ...(now && currentIndex >= 0 ? { current: { index: currentIndex, sinceMs: now.sinceMs } } : {}),
    nowMs: input.nowMs ?? Date.now(),
  });
  return { profileId, ...reachable[decision!.index]!, ...maxVramGb };
}

export interface ProfileModelManagement {
  modelStatus(profileId: string): Promise<{ selection?: { connectionId: string; model: string }; profileRevision?: string }>;
  configureModel(profileId: string, connectionId: string, model: string, expectedRevision: string): Promise<unknown>;
}

/**
 * Save a route's model on its profile. A message and the background profile sync
 * both do this, and Hermes refuses whichever acts on a revision the other has
 * just replaced, so it takes its turn with the other profile writes.
 */
export function saveProfileModel(management: ProfileModelManagement, profileId: string, entry: ModelConfigEntry): Promise<void> {
  return queueProfileWrite(async () => {
    const status = await management.modelStatus(profileId);
    const connectionId = entry.kind === "cloud" ? entry.provider : entry.engine;
    if (status.selection?.connectionId === connectionId && status.selection.model === entry.model) return;
    await management.configureModel(profileId, connectionId, entry.model, status.profileRevision ?? "");
  });
}
