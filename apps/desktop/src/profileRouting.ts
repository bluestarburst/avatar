import { useSyncExternalStore } from "react";
import type { HermesLocalRuntimeBackend, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import type { DeviceModelCatalog, ProfileRoleRoute, RoleRoutingConfiguration } from "@assistant/core/harness-fleet";

/*
 * Profiles & models is the source of truth for where each Hermes profile runs
 * and which model it uses. The composer and the settings page both read this
 * store and save through `saveProfileRoute`, so an edit in either carries over.
 */

type Listener = () => void;
let current: RoleRoutingConfiguration | undefined;
const listeners = new Set<Listener>();

export const profileRoutingStore = {
  get: (): RoleRoutingConfiguration | undefined => current,
  set(next: RoleRoutingConfiguration | undefined): void {
    if (next === current) return;
    current = next;
    for (const listener of listeners) listener();
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useProfileRouting(): RoleRoutingConfiguration | undefined {
  return useSyncExternalStore(profileRoutingStore.subscribe, profileRoutingStore.get, profileRoutingStore.get);
}

/** Assistant-mode conversations run the companion profile; ordinary chats run the General profile. */
export function profileForConversation(mode: "chat" | "assistant" | undefined): string {
  return mode === "assistant" ? "assistant-companion" : "default";
}

type ManageModels = (command: HermesModelsCommand) => Promise<HermesModelsResult>;

/** Reads the saved routing from this computer's Hermes and publishes it. */
export async function loadProfileRouting(manage: ManageModels): Promise<RoleRoutingConfiguration | undefined> {
  const result = await manage({ operation: "role_routing_status" });
  const config = result.status === "ok" ? result.roleRouting : undefined;
  profileRoutingStore.set(config);
  return config;
}

/**
 * Saves one profile's route through Hermes and publishes the result. A local
 * llama.cpp model is first assigned to the profile in the managed runtime.
 */
export async function saveProfileRoute(manage: ManageModels, input: {
  profileId: string;
  route: ProfileRoleRoute;
  localDeviceId: string;
  base?: RoleRoutingConfiguration;
  localBackend?: HermesLocalRuntimeBackend;
  selectLocalModel?: boolean;
  applyLocalProfiles?: boolean;
}): Promise<RoleRoutingConfiguration> {
  const isLocalTarget = input.route.primary.deviceId === input.localDeviceId;
  if (input.selectLocalModel && isLocalTarget && input.route.primary.model.provider === "llamacpp") {
    let backend = input.localBackend;
    if (!backend) {
      const runtime = await manage({ operation: "local_runtime_status" }).catch(() => undefined);
      backend = runtime?.backend ?? runtime?.availableBackends?.[0] ?? undefined;
    }
    if (!backend) throw new Error("This computer has no local inference backend for that model.");
    const selected = await manage({
      operation: "local_runtime_select_profile",
      profileId: input.profileId,
      backend,
      modelId: input.route.primary.model.model,
    });
    if (selected.status !== "ok") {
      throw new Error(selected.reason ?? `Could not assign ${input.route.primary.model.model} to ${input.profileId}.`);
    }
  }
  const base = input.base ?? profileRoutingStore.get();
  const nextConfig: RoleRoutingConfiguration = {
    version: 1,
    profiles: { ...(base?.profiles ?? {}), [input.profileId]: input.route },
  };
  const saved = await manage({
    operation: "role_routing_save",
    roleRouting: nextConfig,
    localDeviceId: input.localDeviceId,
    applyLocalProfiles: Boolean(input.applyLocalProfiles && isLocalTarget),
  });
  if (saved.status !== "ok") throw new Error(saved.reason ?? "Could not save profile routing.");
  const config = saved.roleRouting ?? nextConfig;
  profileRoutingStore.set(config);
  return config;
}

const RUN_LOCALLY_KEY = "assistant.runWorkOnThisComputer.v1";
let runLocally: boolean | undefined;
const runLocallyListeners = new Set<Listener>();

function readRunLocally(): boolean {
  if (runLocally === undefined) {
    try { runLocally = globalThis.localStorage?.getItem(RUN_LOCALLY_KEY) === "1"; } catch { runLocally = false; }
  }
  return runLocally;
}

/**
 * Device-local override: when on, this computer's chats and profile turns run
 * on its own Hermes with its own models instead of the profile's host.
 */
export const runWorkLocallyStore = {
  get: readRunLocally,
  set(next: boolean): void {
    runLocally = next;
    try { globalThis.localStorage?.setItem(RUN_LOCALLY_KEY, next ? "1" : "0"); } catch { /* storage is optional */ }
    for (const listener of runLocallyListeners) listener();
  },
  subscribe(listener: Listener): () => void {
    runLocallyListeners.add(listener);
    return () => runLocallyListeners.delete(listener);
  },
};

export function useRunWorkLocally(): boolean {
  return useSyncExternalStore(runWorkLocallyStore.subscribe, runWorkLocallyStore.get, () => false);
}

/**
 * Routing for "Run work on this computer": every profile's primary becomes this
 * computer, keeping a profile's model when it is already local and otherwise
 * using this computer's default chat model. Backups are dropped because work
 * no longer leaves this computer.
 */
export function pinRoutingToDevice(
  config: RoleRoutingConfiguration,
  deviceId: string,
  localCatalog: DeviceModelCatalog | undefined,
): RoleRoutingConfiguration {
  const profiles = Object.fromEntries(Object.entries(config.profiles).map(([profileId, route]) => {
    const model = route.primary.deviceId === deviceId
      ? route.primary.model
      : localCatalog?.defaultChatModel ?? route.primary.model;
    return [profileId, { primary: { deviceId, model } } satisfies ProfileRoleRoute];
  }));
  return { version: 1, profiles };
}
