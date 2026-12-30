import { expect, it, vi } from "vitest";
import type { ModelConfig, NativeReplicationStore } from "@assistant/core/conversation";
import { refillEmptyDefault, saveComputerModels, seedBuiltinModelConfigs } from "../src/settings/builtinModelConfigs.js";
import { ModelRouteUnavailableError, resolveModelRoute } from "../src/settings/applyModelRoute.js";

const local = (deviceId: string, model = "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS") =>
  ({ kind: "local" as const, deviceId, engine: "avatar-llama", model });
const cloud = { kind: "cloud" as const, provider: "manual", model: "remote" };

function replica(initial: ModelConfig[] = []) {
  const configs = new Map(initial.map(config => [config.configId, config]));
  const putModelConfig = vi.fn(async (config: ModelConfig) => { configs.set(config.configId, config); });
  const store = {
    modelConfigs: async () => [...configs.values()].map(value => ({ kind: "model_config_put" as const, ...value })),
    putModelConfig,
  };
  return { configs, store, putModelConfig };
}

it("writes nothing on a computer that has not synced, then records installed Qwen4 on each desktop", async () => {
  const { configs, store, putModelConfig } = replica();
  // The newest write wins, so an empty config here would erase the account's own.
  expect(await seedBuiltinModelConfigs(store)).toBe(false);
  expect(putModelConfig).not.toHaveBeenCalled();
  await saveComputerModels(store, "a", [local("a"), local("a", "small")]);
  await saveComputerModels(store, "b", [local("b", "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS")]);
  await saveComputerModels(store, "b", [local("b", "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS")]);
  expect(configs.get("performance")?.entries).toEqual([local("b", "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS"), local("a")]);
});

it("bootstraps existing accounts without copying unrelated models or paid providers", async () => {
  const { configs, store } = replica([{ configId: "default", name: "Default", entries: [cloud, local("a", "small"), local("b")] }]);
  await seedBuiltinModelConfigs(store);
  expect(configs.get("performance")?.entries).toEqual([local("b")]);
  expect(configs.get("default")?.entries[0]).toEqual(cloud);
});

it("respects a removed config and refuses to discard another device to fit a new entry", async () => {
  const { store, putModelConfig } = replica([{ configId: "default", name: "Default", entries: [] }]);
  await seedBuiltinModelConfigs({ ...store, modelConfigs: async () => [
    ...await store.modelConfigs(), { kind: "model_config_removed", configId: "performance" },
  ] });
  expect(putModelConfig).not.toHaveBeenCalled();
  const full = replica([{ configId: "performance", name: "Performance", entries: Array.from({ length: 16 }, (_, i) => local(String(i))) }]);
  await expect(saveComputerModels(full.store, "new", [local("new")])).rejects.toThrow("full");
  expect(full.putModelConfig).not.toHaveBeenCalled();
});

it("never runs a specialist on Default when Performance is absent or unreachable", async () => {
  const { store, configs } = replica([{ configId: "default", name: "Default", entries: [cloud] }]);
  const profileTemplates = async () => [{ kind: "profile_template_put", template: { templateId: "builder", modelConfigId: "performance" } }];
  const input = {
    store: { ...store, profileTemplates } as Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">,
    conversationId: "builder:task:1",
    resolveLocal: (entry: { model: string }) => entry.model,
    dynamicEntries: () => [local("pc", "small")],
  };
  await expect(resolveModelRoute(input)).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  configs.set("performance", { configId: "performance", name: "Performance", entries: [] });
  await expect(resolveModelRoute(input)).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  configs.get("performance")!.entries.push(local("pc"));
  expect((await resolveModelRoute(input))?.entry).toEqual(local("pc"));
});

it("fills a Default saved without entries, and nothing else", async () => {
  const dynamic = { firstTokenMs: 1000, minContextTokens: 65536, minTokensPerSecond: 20 };
  const { configs, store } = replica([
    { configId: "default", name: "Mine", entries: [], dynamic }, { configId: "performance", name: "Performance", entries: [] },
  ]);
  expect(await refillEmptyDefault(store, async () => null)).toBe(false);
  expect(await refillEmptyDefault(store, async () => local("a"))).toBe(true);
  expect(configs.get("default")).toEqual({ configId: "default", name: "Mine", entries: [local("a")], dynamic });
  expect(configs.get("performance")?.entries).toEqual([]);
  expect(await refillEmptyDefault(store, async () => local("b"))).toBe(false);
});

it("leaves a missing Default, and one another device filled meanwhile", async () => {
  const missing = replica();
  expect(await refillEmptyDefault(missing.store, async () => local("a"))).toBe(false);
  expect(missing.putModelConfig).not.toHaveBeenCalled();
  const { configs, store } = replica([{ configId: "default", name: "Default", entries: [] }]);
  expect(await refillEmptyDefault(store, async () => {
    configs.set("default", { configId: "default", name: "Default", entries: [cloud] });
    return local("a");
  })).toBe(false);
  expect(configs.get("default")?.entries).toEqual([cloud]);
});

it("gives a specialist with no template no route, and never Avatar's Default", async () => {
  const { store } = replica([{ configId: "default", name: "Default", entries: [cloud] }]);
  const input = {
    store: { ...store, profileTemplates: async () => [] } as Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">,
    resolveLocal: (entry: { model: string }) => entry.model,
  };
  await expect(resolveModelRoute({ ...input, conversationId: "builder" })).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  await expect(resolveModelRoute({ ...input, conversationId: "builder:task:1" })).rejects.toBeInstanceOf(ModelRouteUnavailableError);
});

it("keeps Avatar's route on Default while a specialist's missing Performance is unavailable", async () => {
  const { store } = replica([{ configId: "default", name: "Default", entries: [cloud] }]);
  const profileTemplates = async () => [
    { kind: "profile_template_put", template: { templateId: "assistant-companion", modelConfigId: "default" } },
    { kind: "profile_template_put", template: { templateId: "builder", modelConfigId: "performance" } },
  ];
  const input = {
    store: { ...store, profileTemplates } as Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">,
    resolveLocal: (entry: { model: string }) => entry.model,
  };
  expect((await resolveModelRoute({ ...input, conversationId: "assistant-companion" }))?.entry).toEqual(cloud);
  await expect(resolveModelRoute({ ...input, conversationId: "builder" })).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  // Opening the specialist first changes nothing about Avatar's route.
  expect((await resolveModelRoute({ ...input, conversationId: "assistant-companion" }))?.entry).toEqual(cloud);
});

it("runs this computer's own model when the shared Default names only other computers", async () => {
  const route = (entries: ModelConfig["entries"], ownModel: () => ReturnType<typeof local> | null, conversationId = "assistant-companion") => {
    const { store, putModelConfig } = replica([
      { configId: "default", name: "Default", entries }, { configId: "performance", name: "Performance", entries: [local("mac")] },
    ]);
    const profileTemplates = async () => [
      { kind: "profile_template_put", template: { templateId: "assistant-companion", modelConfigId: "default" } },
      { kind: "profile_template_put", template: { templateId: "builder", modelConfigId: "performance" } },
    ];
    return resolveModelRoute({
      store: { ...store, profileTemplates } as Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">,
      conversationId, ownModel, canUseCloud: () => false,
      resolveLocal: entry => entry.deviceId === "pc" && entry.model === "installed" ? entry.model : undefined,
    }).then(result => { expect(putModelConfig).not.toHaveBeenCalled(); return result?.entry; });
  };
  const own = () => local("pc", "installed");
  expect(await route([local("mac", "small")], own)).toEqual(own());
  // A computer without a model, one this Default already covers, and an online choice keep the error.
  await expect(route([local("mac", "small")], () => null)).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  await expect(route([local("pc", "removed")], own)).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  await expect(route([cloud], own)).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  await expect(route([], own, "builder")).rejects.toBeInstanceOf(ModelRouteUnavailableError);
});
