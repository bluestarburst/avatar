import { afterEach, expect, it } from "vitest";
import { DEFAULT_DYNAMIC_FLOORS, type ModelConfig, type ProfileTemplate } from "@assistant/core/conversation";
import { ModelRouteUnavailableError, resolveModelRoute, type RouteMemory } from "../src/settings/applyModelRoute.js";
import { backgroundProfileJobs } from "../src/settings/backgroundProfiles.js";
import { backgroundProfileTemplate } from "../src/settings/defaultProfileTemplates.js";
import { recordRoute, resetRouteStateForTests } from "../src/settings/routeState.js";

afterEach(resetRouteStateForTests);
const local = { kind: "local" as const, deviceId: "pc", engine: "strata", model: "qwen" };
const cloud = { kind: "cloud" as const, provider: "xai", model: "grok-1" };
const stock = backgroundProfileTemplate("curiosity", "pc");
const curiosity = { ...stock, background: { ...stock.background!, enabled: true } };
/** The loaded local model has filled the GPU. */
const memory: RouteMemory = { freeBytes: () => 0, needBytes: () => 0, performance: () => ({}), dynamicEntries: () => [local] };

const route = (conversationId: string, config: Partial<ModelConfig>, over: Partial<ProfileTemplate> = {}, installed = true) => resolveModelRoute({
  store: {
    profileTemplates: async () => [{ kind: "profile_template_put", template: { ...curiosity, ...over } }],
    modelConfigs: async () => ["default", "own"].map(configId => ({ kind: "model_config_put" as const, configId, name: configId, entries: [], ...config })),
  } as never,
  conversationId, memory: installed ? memory : { ...memory, dynamicEntries: () => [] },
  resolveLocal: entry => installed ? entry.model : undefined, canUseCloud: () => true, nowMs: 10 * 60_000,
}).then(found => found?.entry.kind);

it("never lets background work reach a paid service through the shared list", async () => {
  expect(await route("assistant-companion", { entries: [cloud, local] })).toBe("cloud");
  expect(await route("curiosity", { entries: [cloud, local] })).toBe("local");
  // A list the user gave that profile on purpose is respected.
  expect(await route("curiosity", { entries: [cloud, local] }, { modelConfigId: "own" })).toBe("cloud");
  const failure = await route("curiosity", { entries: [cloud] }, {}, false).catch(error => error);
  expect(failure).toBeInstanceOf(ModelRouteUnavailableError);
  expect(failure.onlineOnly).toBe(true);
  const rows = [{ kind: "profile_template_put" as const, template: curiosity }];
  expect(backgroundProfileJobs(rows as never, "pc", ["curiosity"])[0]!.active).toBe(true);
  expect(backgroundProfileJobs(rows as never, "pc", ["curiosity"], new Set(["curiosity"]))[0]!.active).toBe(false);
});

it("switches to an online-first model although the GPU is full, and keeps a backup behind the local one", async () => {
  recordRoute("assistant-companion", local, 0);
  expect(await route("assistant-companion", { entries: [cloud, local] })).toBe("cloud");
  expect(await route("assistant-companion", { entries: [local, cloud], dynamic: DEFAULT_DYNAMIC_FLOORS })).toBe("local");
});
