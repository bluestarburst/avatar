import { describe, expect, it } from "vitest";
import {
  AUTO_TARGET,
  ConversationTargetStore,
  TARGET_SELECTION_MAX_CONVERSATIONS,
  assignedModelForWorkType,
  bestHostDevice,
  catalogFromLegacyModelStatus,
  catalogHasReadyModel,
  describeConversationRoute,
  deviceModelCatalogSchema,
  harnessCommandSchema,
  resolveConversationRoute,
  withPurposeAssignment,
  type AssistantTeamConfiguration,
  type DeviceModelCatalog,
  type HermesModelReference,
  type PickerDeviceCapabilities,
} from "../src/harness-fleet/index.js";

const ref = (model: string, provider = "ollama", connectionId = provider): HermesModelReference =>
  ({ version: 1, provider, model, connectionId });
const small = ref("qwen3.5:0.8b");
const large = ref("qwen3.8:27b");
const cloud = ref("claude-opus-5", "anthropic");

function device(deviceId: string, overrides: Partial<PickerDeviceCapabilities> = {}): PickerDeviceCapabilities {
  return { deviceId, displayName: deviceId, status: "online", isLocal: false, isConversationHost: false, canHostConversations: true, ...overrides };
}

function catalog(deviceId: string, ready: HermesModelReference[], extra: Partial<DeviceModelCatalog> = {}): DeviceModelCatalog {
  return deviceModelCatalogSchema.parse({
    version: 1,
    deviceId,
    connections: [
      { connectionId: "ollama", provider: "ollama", name: "Ollama", kind: "local", configured: true,
        models: [small, large].map((item) => ({ model: item.model, ready: ready.some((r) => r.model === item.model) })) },
      { connectionId: "anthropic", provider: "anthropic", name: "Anthropic", kind: "cloud", configured: ready.includes(cloud),
        models: [{ model: cloud.model, ready: ready.includes(cloud) }] },
    ],
    assignments: { conversation: small, workers: small, vision: small },
    defaultChatModel: small,
    ...extra,
  });
}

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

describe("conversation route", () => {
  const mac = device("mac", { isLocal: true, isConversationHost: true });
  const windows = device("windows", { displayName: "Morgan-PC" });

  it("defaults to the current host and its Hermes default model with nothing stored", () => {
    const route = resolveConversationRoute({ devices: [mac, windows], catalogs: { mac: catalog("mac", [small]) } });
    expect(route).toEqual({ status: "ready", deviceId: "mac", targetStatus: "online", displayModel: small, modelLocked: false });
    expect(describeConversationRoute(route, [mac, windows])).toBeUndefined();
  });

  it("sends an explicit model only when the host reports it ready", () => {
    const catalogs = { mac: catalog("mac", [small, large]) };
    const conversation = { deviceId: "auto", model: large } as const;
    expect(resolveConversationRoute({ devices: [mac], catalogs, conversation })).toMatchObject({ model: large, displayModel: large });
    const missing = resolveConversationRoute({ devices: [mac], catalogs: { mac: catalog("mac", [small]) }, conversation });
    expect(missing).toMatchObject({ status: "ready", displayModel: small, fallback: { reason: "model_unavailable", requestedModel: large } });
    expect(missing.status === "ready" && missing.model).toBeFalsy();
    expect(describeConversationRoute(missing, [mac])).toBe("qwen3.8:27b isn't available on mac. Using its default model.");
  });

  it("forwards a choice while the host catalog is still loading; the host validates it", () => {
    const route = resolveConversationRoute({ devices: [mac], catalogs: {}, conversation: { deviceId: "auto", model: cloud } });
    expect(route).toMatchObject({ model: cloud });
  });

  it("prefers the conversation selection over the account default", () => {
    const route = resolveConversationRoute({
      devices: [mac],
      catalogs: { mac: catalog("mac", [small, large, cloud]) },
      accountDefault: { deviceId: "auto", model: cloud },
      conversation: { deviceId: "auto", model: large },
    });
    expect(route).toMatchObject({ model: large });
    const inherited = resolveConversationRoute({
      devices: [mac], catalogs: { mac: catalog("mac", [small, cloud]) }, accountDefault: { deviceId: "auto", model: cloud },
    });
    expect(inherited).toMatchObject({ model: cloud });
  });

  it("keeps Assistant-mode turns on Hermes' conversation assignment", () => {
    const route = resolveConversationRoute({
      devices: [mac], catalogs: { mac: catalog("mac", [small, large]) }, conversationMode: "assistant", conversation: { deviceId: "auto", model: large },
    });
    expect(route).toMatchObject({ modelLocked: true, displayModel: small });
    expect(route.status === "ready" && route.model).toBeFalsy();
  });

  it("never moves a turn off an offline host; it queues and suggests an online computer", () => {
    const offlineHost = device("windows", { displayName: "Morgan-PC", status: "offline", isConversationHost: true });
    const localMac = device("mac", { isLocal: true, displayName: "MacBook" });
    const route = resolveConversationRoute({ devices: [offlineHost, localMac], catalogs: {} });
    expect(route).toMatchObject({ status: "ready", deviceId: "windows", targetStatus: "offline", suggestion: { deviceId: "mac", reason: "host_unreachable" } });
    expect(describeConversationRoute(route, [offlineHost, localMac])).toBe("Morgan-PC is offline. Messages send when it reconnects.");
  });

  it("reports an offline pinned computer and stays on the current host", () => {
    const offline = { ...windows, status: "offline" as const };
    const route = resolveConversationRoute({ devices: [mac, offline], catalogs: {}, accountDefault: { deviceId: "windows", model: "auto" } });
    expect(route).toMatchObject({ deviceId: "mac", fallback: { reason: "offline", requestedDeviceId: "windows" } });
    expect(route.status === "ready" && route.suggestion).toBeFalsy();
    expect(describeConversationRoute(route, [mac, offline])).toBe("Morgan-PC is offline. Using mac.");
    const unknown = resolveConversationRoute({ devices: [mac], catalogs: {}, conversation: { deviceId: "gone", model: "auto" } });
    expect(unknown).toMatchObject({ fallback: { reason: "unknown_device", requestedDeviceId: "gone" } });
  });

  it("offers to switch back when the pinned computer is online again, without switching", () => {
    const route = resolveConversationRoute({ devices: [mac, windows], catalogs: {}, accountDefault: { deviceId: "windows", model: "auto" } });
    expect(route).toMatchObject({ deviceId: "mac", suggestion: { deviceId: "windows", reason: "preferred_online" } });
    expect(describeConversationRoute(route, [mac, windows])).toBe("Morgan-PC is online. This chat still runs on mac.");
  });

  it("is unavailable without any host, and suggests the best online desktop", () => {
    const phoneOnly = device("phone", { canHostConversations: false });
    expect(resolveConversationRoute({ devices: [phoneOnly], catalogs: {} })).toEqual({ status: "unavailable", reason: "no_host" });
    const route = resolveConversationRoute({ devices: [phoneOnly, windows], catalogs: {} });
    expect(route).toEqual({ status: "unavailable", reason: "no_host", suggestion: { deviceId: "windows", reason: "host_unreachable" } });
    expect(describeConversationRoute(route, [windows])).toBe("No computer is hosting your chats. Use Morgan-PC?");
  });

  it("ranks hosts by readiness, always-on power and catalog, deterministically", () => {
    const laptop = device("a-laptop", { assistantCapabilities: { hermesReady: true, localModelReady: true, alwaysOn: false, power: "battery" } });
    const tower = device("b-tower", { assistantCapabilities: { hermesReady: true, localModelReady: false, alwaysOn: true, power: "ac" } });
    const broken = device("c-broken", { assistantCapabilities: { hermesReady: false, localModelReady: true, alwaysOn: true, power: "ac" } });
    expect(bestHostDevice([laptop, tower, broken], {})?.deviceId).toBe("b-tower");
    expect(bestHostDevice([device("z"), device("y")], {})?.deviceId).toBe("y");
    expect(bestHostDevice([{ ...tower, status: "connecting" }], {})).toBeUndefined();
  });
});

describe("model catalog", () => {
  it("treats only configured, ready models as usable", () => {
    const value = catalog("mac", [small]);
    expect(catalogHasReadyModel(value, small)).toBe(true);
    expect(catalogHasReadyModel(value, large)).toBe(false);
    expect(catalogHasReadyModel(value, cloud)).toBe(false);
    expect(catalogHasReadyModel(value, { ...small, connectionId: "other" })).toBe(false);
  });

  it("adapts the legacy Ollama-only status for older hosts", () => {
    const legacy = catalogFromLegacyModelStatus("old", { supported: true, provider: "ollama", selectedModel: small.model, availableModels: [small.model] });
    expect(legacy.defaultChatModel).toEqual(small);
    expect(catalogHasReadyModel(legacy, small)).toBe(true);
  });

  it("reads background models through Hermes' inheritance", () => {
    const value = catalog("mac", [small], { assignments: { conversation: small, workers: large, vision: small, research: cloud } });
    expect(assignedModelForWorkType(value, "research")).toEqual(cloud);
    expect(assignedModelForWorkType(value, "coding")).toEqual(large);
    expect(assignedModelForWorkType(value, "computer_use")).toEqual(large);
    expect(assignedModelForWorkType(undefined, "vision")).toBeUndefined();
  });

  it("assigns one purpose and stops vision inheriting the profile model", () => {
    const configuration: AssistantTeamConfiguration = {
      version: 2, feature: "hermes_bot_team_v1", enabled: true, goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false,
      assignments: { conversation: small, planning: small, workers: small, vision: small }, modelInheritance: { vision: true },
    };
    const next = withPurposeAssignment(configuration, "vision", large);
    expect(next.assignments.vision).toEqual(large);
    expect(next.modelInheritance).toEqual({ vision: false });
    expect(configuration.assignments.vision).toEqual(small);
    expect(withPurposeAssignment(configuration, "research", cloud).modelInheritance).toEqual({ vision: true });
  });

  it("accepts the catalog and assignment harness actions strictly", () => {
    const base = { commandId: "c1", expectedAuthorityEpoch: "a1" };
    expect(harnessCommandSchema.parse({ ...base, action: "model.catalog" }).action).toBe("model.catalog");
    expect(harnessCommandSchema.parse({ ...base, action: "model.assign", purpose: "research", reference: cloud }).action).toBe("model.assign");
    expect(() => harnessCommandSchema.parse({ ...base, action: "model.assign", purpose: "chat", reference: cloud })).toThrow();
    expect(() => harnessCommandSchema.parse({ ...base, action: "model.assign", purpose: "research", reference: { ...cloud, apiKey: "x" } })).toThrow();
  });
});

describe("conversation target store", () => {
  it("persists per conversation with an account default for new chats", () => {
    const storage = new MemoryStorage();
    const store = new ConversationTargetStore(storage, "account-a", () => 1);
    expect(store.effective(undefined)).toEqual(AUTO_TARGET);
    store.select("chat-1", { deviceId: "mac", model: large });
    expect(store.forConversation("chat-1")).toEqual({ deviceId: "mac", model: large });
    expect(store.effective("new-chat")).toEqual({ deviceId: "mac", model: large });
    store.adopt("chat-2");
    store.select("chat-3", { deviceId: "auto", model: cloud });
    const reloaded = new ConversationTargetStore(storage, "account-a");
    expect(reloaded.forConversation("chat-1")).toEqual({ deviceId: "mac", model: large });
    expect(reloaded.forConversation("chat-2")).toEqual({ deviceId: "mac", model: large });
    expect(reloaded.defaults()).toEqual({ deviceId: "auto", model: cloud });
    expect(new ConversationTargetStore(storage, "account-b").defaults()).toEqual(AUTO_TARGET);
    reloaded.forget("chat-1");
    expect(new ConversationTargetStore(storage, "account-a").forConversation("chat-1")).toBeUndefined();
  });

  it("resets corrupt data to Auto and bounds remembered conversations", () => {
    const storage = new MemoryStorage();
    storage.setItem("assistant.conversationTargets.v1:account", "{not json");
    let time = 0;
    const store = new ConversationTargetStore(storage, "account", () => time++);
    expect(store.defaults()).toEqual(AUTO_TARGET);
    for (let index = 0; index <= TARGET_SELECTION_MAX_CONVERSATIONS; index += 1) store.select(`chat-${index}`, { deviceId: "auto", model: small });
    const reloaded = new ConversationTargetStore(storage, "account");
    expect(reloaded.forConversation("chat-0")).toBeUndefined();
    expect(reloaded.forConversation(`chat-${TARGET_SELECTION_MAX_CONVERSATIONS}`)).toEqual({ deviceId: "auto", model: small });
    expect(() => store.select("chat", { deviceId: "", model: "auto" })).toThrow();
  });

  it("keeps working when storage throws", () => {
    const storage = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    const store = new ConversationTargetStore(storage, "account");
    store.select("chat", { deviceId: "auto", model: large });
    expect(store.forConversation("chat")).toEqual({ deviceId: "auto", model: large });
  });
});
