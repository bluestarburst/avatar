import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, JsonFileMemoryStore, runAgentMode, selectModelProvider, SkillCatalog } from "../src/index.js";

describe("assistant agent primitives", () => {
  it("writes, lists, and searches local memory records", async () => {
    const store = new InMemoryMemoryStore();
    await store.write({
      kind: "conversation",
      title: "Camera automation",
      body: "Notify the phone when a person appears.",
      tags: ["automation", "camera"]
    });

    expect(await store.search("phone")).toHaveLength(1);
    expect(await store.search("camera", ["task"])).toHaveLength(0);
    expect(await store.list()).toHaveLength(1);
  });

  it("persists memory records to disk and reloads them across store instances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "assistant-memory-"));
    const filePath = join(dir, "memory.json");
    try {
      const first = new JsonFileMemoryStore(filePath);
      await first.write({
        kind: "automation",
        title: "Doorbell",
        body: "Send a phone notification when a person appears.",
        tags: ["notification"]
      });

      const second = new JsonFileMemoryStore(filePath);
      expect(await second.search("doorbell")).toMatchObject([
        {
          kind: "automation",
          title: "Doorbell"
        }
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("imports and discovers agentskills-compatible skills", () => {
    const catalog = new SkillCatalog();
    catalog.importAgentskillsSkill({
      id: "research.web",
      name: "Web Research",
      source: "github:example/research",
      description: "Research with citations.",
      tools: ["browser.search", "memory.write"]
    });

    expect(catalog.discover("citations")).toMatchObject([
      {
        id: "research.web",
        standard: "agentskills.io"
      }
    ]);
  });

  it("selects local providers before BYO cloud when local-first preference is configured", () => {
    const result = selectModelProvider(
      [
        { id: "byo", kind: "byo-cloud", label: "Cloud", available: true },
        { id: "ollama", kind: "ollama", label: "Ollama", available: true }
      ],
      ["ollama", "local-endpoint", "byo-cloud"]
    );

    expect(result.provider?.id).toBe("ollama");
  });

  it("supports on-demand, scheduled, and continuous execution modes with traces", () => {
    const providers = [{ id: "ollama", kind: "ollama" as const, label: "Ollama", available: true }];
    const baseSpec = {
      id: "assistant",
      name: "Assistant",
      intelligence: { providerPreference: ["ollama" as const] },
      engine: { maxToolCalls: 4, allowCloudFallback: false },
      tools: ["notification.create"],
      memory: { enabledKinds: ["conversation" as const], retrievalLimit: 5 },
      learning: { recordTraces: true, allowSpecSuggestions: true }
    };

    expect(runAgentMode({ ...baseSpec, mode: "on-demand" }, "hello", providers).trace?.mode).toBe("on-demand");
    expect(runAgentMode({ ...baseSpec, mode: "scheduled" }, "digest", providers).nextRunAt).toBeDefined();
    expect(runAgentMode({ ...baseSpec, mode: "continuous" }, "watch", providers).trace?.mode).toBe("continuous");
  });
});
