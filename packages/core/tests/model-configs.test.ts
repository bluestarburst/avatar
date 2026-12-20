import { expect, it } from "vitest";
import { DEFAULT_DYNAMIC_FLOORS, defaultModelConfig, deviceMaySpawn, firstReachable, profileModelConfigId, routeLabel, withComputerDefaultEntries, type ModelConfigEntry } from "../src/conversation/workspaceClient.js";

const local = (deviceId: string, model: string): ModelConfigEntry => ({ kind: "local", deviceId, engine: "ollama", model });
const cloud = (model: string): ModelConfigEntry => ({ kind: "cloud", provider: "anthropic", model });

it("uses the first reachable entry and says where that was", () => {
  const config = defaultModelConfig({
    locals: [local("mac", "qwen"), local("pc", "gemma")],
    clouds: [cloud("claude")],
  });
  const here = firstReachable(config, entry => entry.kind === "cloud" || entry.deviceId === "pc");
  expect(here).toEqual(local("pc", "gemma"));
  expect(routeLabel(here!, "Windows-Host")).toBe("Windows-Host · ollama · gemma");
  expect(firstReachable(config, () => false)).toBeNull();
});

it("lets a computer run a profile when the config has a cloud entry or a local model for it", () => {
  const entries = [local("pc", "gemma")];
  expect(deviceMaySpawn({ entries, deviceId: "pc", localFits: true })).toBe(true);
  expect(deviceMaySpawn({ entries, deviceId: "pc", localFits: false })).toBe(false);
  expect(deviceMaySpawn({ entries, deviceId: "phone" })).toBe(false);
  expect(deviceMaySpawn({ entries: [cloud("claude"), ...entries], deviceId: "phone" })).toBe(true);
  expect(deviceMaySpawn({ deviceId: "phone" })).toBe(true);
});

it("names a profile's config and never lets a specialist without a template borrow Default", () => {
  expect(profileModelConfigId("assistant-companion")).toBe("default");
  expect(profileModelConfigId("assistant-companion", { modelConfigId: "default" })).toBe("default");
  expect(profileModelConfigId("builder")).toBeUndefined();
  expect(profileModelConfigId("builder", { modelConfigId: "performance" })).toBe("performance");
});

it("lets one computer's auto setup replace only its own Default entries", () => {
  const existing = { ...defaultModelConfig({ locals: [local("pc", "old"), local("mac", "qwen")], clouds: [cloud("claude")] }), name: "Mine" };
  const next = withComputerDefaultEntries(existing, "pc", [local("pc", "new")] as never);
  expect(next.name).toBe("Mine");
  expect(next.entries).toEqual([local("pc", "new"), local("mac", "qwen"), cloud("claude")]);
  expect(next.dynamic).toEqual(DEFAULT_DYNAMIC_FLOORS);
});
