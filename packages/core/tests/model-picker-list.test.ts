import { describe, expect, it } from "vitest";
import {
  buildModelPickerList,
  catalogModelCandidates,
  deviceModelCatalogSchema,
} from "../src/harness-fleet/index.js";

const catalog = deviceModelCatalogSchema.parse({
  version: 1,
  deviceId: "desktop-1",
  connections: [
    {
      connectionId: "openrouter", provider: "openrouter", name: "OpenRouter", kind: "cloud", configured: true,
      models: [{ model: "anthropic/claude-opus-5.5", ready: true }],
    },
    {
      connectionId: "ollama", provider: "ollama", name: "Ollama", kind: "local", configured: true,
      models: [
        { model: "avatar-qwen3-5-4b:d8b0f5e9760c-64k", ready: true, label: "Qwen3.5 4B" },
        { model: "assistant-qa-tool-probe:latest", ready: true },
        { model: "hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M", ready: true },
        { model: "gemma4:latest", ready: false, label: "Gemma 4" },
      ],
    },
    {
      connectionId: "llamacpp", provider: "llamacpp", name: "Local inference", kind: "local", configured: true,
      models: [{ model: "bonsai2.5:27b", ready: true }],
    },
    {
      connectionId: "anthropic", provider: "anthropic", name: "Anthropic", kind: "cloud", configured: false,
      models: [{ model: "claude-sonnet-5-5", ready: false }],
    },
  ],
});

const labels = (list: ReturnType<typeof buildModelPickerList>) =>
  list.groups.map((group) => [group.name, group.models.map((model) => model.label)]);

describe("model picker list", () => {
  it("offers only runnable curated models, grouped with local providers first", () => {
    const list = buildModelPickerList(catalogModelCandidates(catalog));
    expect(labels(list)).toEqual([
      ["Ollama", ["Qwen3.5 4B"]],
      ["Local inference", ["bonsai2.5:27b"]],
      ["OpenRouter", ["anthropic/claude-opus-5.5"]],
    ]);
    expect(list.hiddenUnavailable).toBe(2);
    expect(list.hiddenOtherLocal).toBe(2);
  });

  it("keeps a selected uncurated tag visible and reveals the rest on request", () => {
    const pinned = { version: 1 as const, provider: "ollama", model: "assistant-qa-tool-probe:latest", connectionId: "ollama" };
    expect(labels(buildModelPickerList(catalogModelCandidates(catalog), { pinned: [pinned] }))[0])
      .toEqual(["Ollama", ["Qwen3.5 4B", "assistant-qa-tool-probe:latest"]]);
    const all = buildModelPickerList(catalogModelCandidates(catalog), { showOtherLocal: true });
    expect(all.groups[0]!.models).toHaveLength(3);
    expect(all.hiddenOtherLocal).toBe(0);
    expect(all.hiddenUnavailable).toBe(2);
  });
});
