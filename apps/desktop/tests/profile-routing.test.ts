import { describe, expect, it, vi } from "vitest";
import type { HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import { deviceModelCatalogSchema, type HermesModelReference, type RoleRoutingConfiguration } from "@assistant/core/harness-fleet";
import { pinRoutingToDevice, profileRoutingStore, saveProfileRoute } from "../src/profileRouting.js";

const ref = (model: string, connectionId = "ollama", provider = connectionId): HermesModelReference => ({ version: 1, provider, model, connectionId });
const bonsai = ref("bonsai2.5:27b", "llamacpp");
const qwen = ref("qwen3.5:4b");

describe("profile routing", () => {
  it("assigns a local llama.cpp model on this computer's backend, saves, and publishes the route", async () => {
    const commands: HermesModelsCommand[] = [];
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      commands.push(command);
      if (command.operation === "local_runtime_status") return { status: "ok", backend: "metal" } as HermesModelsResult;
      if (command.operation === "role_routing_save") return { status: "ok", roleRouting: command.roleRouting } as HermesModelsResult;
      return { status: "ok" } as HermesModelsResult;
    });
    const seen: (RoleRoutingConfiguration | undefined)[] = [];
    const unsubscribe = profileRoutingStore.subscribe(() => seen.push(profileRoutingStore.get()));
    const base: RoleRoutingConfiguration = { version: 1, profiles: { "assistant-companion": { primary: { deviceId: "mac", model: qwen } } } };
    const saved = await saveProfileRoute(manage, {
      profileId: "default", route: { primary: { deviceId: "mac", model: bonsai } }, localDeviceId: "mac", base, selectLocalModel: true,
    });
    unsubscribe();
    expect(commands.find((command) => command.operation === "local_runtime_select_profile"))
      .toEqual({ operation: "local_runtime_select_profile", profileId: "default", backend: "metal", modelId: "bonsai2.5:27b" });
    expect(Object.keys(saved.profiles)).toEqual(["assistant-companion", "default"]);
    expect(seen.at(-1)).toBe(saved);
  });

  it("pins every profile to this computer for Run work on this computer", () => {
    const localCatalog = deviceModelCatalogSchema.parse({ version: 1, deviceId: "mac", connections: [], defaultChatModel: qwen });
    const pinned = pinRoutingToDevice({
      version: 1,
      profiles: {
        default: { primary: { deviceId: "windows", model: bonsai }, backup: { deviceId: "mac", model: qwen } },
        "assistant-companion": { primary: { deviceId: "mac", model: ref("qwen3:8b") } },
      },
    }, "mac", localCatalog);
    expect(pinned.profiles).toEqual({
      default: { primary: { deviceId: "mac", model: qwen } },
      "assistant-companion": { primary: { deviceId: "mac", model: ref("qwen3:8b") } },
    });
  });
});
