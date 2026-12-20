// @vitest-environment happy-dom
// Real catalog, gating and profile-model code; only the native Tauri boundary is replaced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessModelStatus, HermesModelReference } from "@assistant/core/harness-fleet";

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));

import {
  fitsStorage,
  needsNewerOllama,
  hideOllamaCopies,
  loadLocalModelCatalog,
  ollamaEngine,
  prepareLocalModelReference,
  UPDATE_RUNTIMES_FOR_MODEL,
  setupOllamaModel,
} from "../src/localModelCatalog.js";
import { desktopModelCatalog } from "../src/uiState.js";

const entry = (id: string) => {
  const found = desktopModelCatalog.find((item) => item.id === id);
  if (!found) throw new Error(`${id} is not in the catalog`);
  return found;
};
const GB = 1e9;
const inkling = "hf.co/ggml-org/Inkling-2-Mini-GGUF:IQ4_NL";

function nativeStatus(overrides: Record<string, unknown> = {}) {
  return {
    provider: "ollama", installed: true, serverReachable: true, models: [],
    recommendedModel: "qwen3.5:0.8b", selectedModel: "qwen3.5:0.8b", status: "ready",
    systemMemoryGb: 64, version: "0.40.19", availableStorageBytes: 100 * GB, ...overrides,
  };
}

function status(connectionModels: string[], overrides: Partial<HarnessModelStatus> = {}): HarnessModelStatus {
  return {
    supported: true, provider: "ollama", availableModels: connectionModels, systemMemoryGb: 64,
    connections: [{ id: "ollama", name: "Ollama", models: connectionModels, allowsExactModel: false }],
    ...overrides,
  };
}

const reference = (model: string): HermesModelReference => ({ version: 1, provider: "ollama", connectionId: "ollama", model });

beforeEach(() => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  native.invoke.mockReset();
});
afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("Ollama version gate", () => {
  it("blocks only a model whose minimum is above a running server that reports a version", () => {
    expect(needsNewerOllama(entry(inkling), "0.40.2")).toBe(true);
    expect(needsNewerOllama(entry(inkling), "0.40.19")).toBe(false);
    expect(needsNewerOllama(entry(inkling), undefined)).toBe(false);
    expect(needsNewerOllama(entry("qwen3.5:4b"), "0.1.0")).toBe(false);
    expect(needsNewerOllama(entry("qwen4:35b-a3b"), "0.40.19")).toBe(true);
    expect(needsNewerOllama(entry("qwen4:35b-a3b"), "0.40.21")).toBe(false);
  });

  it("tells the person to update instead of pulling on an older server", async () => {
    native.invoke.mockImplementation(async (command: string) => (command === "assistant_desktop_ollama_status" ? nativeStatus({ version: "0.40.2" }) : undefined));
    await expect(prepareLocalModelReference(reference("qwen4:35b-a3b"))).rejects.toThrow(UPDATE_RUNTIMES_FOR_MODEL);
    expect(native.invoke).not.toHaveBeenCalledWith("assistant_desktop_ollama_pull", expect.anything());
  });
});

describe("Ollama storage gate", () => {
  it("offers a download only when twice the file plus 2 GiB is free", () => {
    expect(fitsStorage(entry(inkling), 40 * GB)).toBe(false);
    expect(fitsStorage(entry(inkling), 41 * GB)).toBe(true);
    expect(fitsStorage(entry("qwen4:35b-a3b"), 75 * GB)).toBe(false);
    expect(fitsStorage(entry("qwen4:35b-a3b"), 77 * GB)).toBe(true);
    // Without a measurement, or a model without a size, nothing is hidden.
    expect(fitsStorage(inkling, undefined)).toBe(true);
    expect(fitsStorage(entry("qwen3.5:4b"), 1 * GB)).toBe(true);
  });

  it("exposes Qwen4 35B-A3B in the catalog", () => {
    expect(entry("qwen4:35b-a3b")).toEqual({
      id: "qwen4:35b-a3b",
      label: "Qwen4 35B-A3B",
      minimumMemoryGb: 32,
      downloadBytes: 37_000_000_000,
      minimumOllamaVersion: "0.40.21",
    });
  });
});

const copy = "avatar-qwen3-5-4b:0123456789ab-g20";

describe("profile model picker", () => {
  it("offers source tags and keeps an Avatar copy only while it is selected", () => {
    expect(hideOllamaCopies(status(["qwen3.5:4b", copy, inkling])).connections?.[0]?.models).toEqual(["qwen3.5:4b", inkling]);
    expect(hideOllamaCopies(status(["qwen3.5:4b", copy], { selectedModel: copy })).availableModels).toEqual(["qwen3.5:4b", copy]);
  });

  it("keeps an assigned model without loading a copy for a new selection", async () => {
    native.invoke.mockImplementation(async (command: string) =>
      command === "assistant_desktop_ollama_status" ? nativeStatus({ models: ["qwen3.5:4b"] }) : undefined);
    await expect(prepareLocalModelReference(reference("qwen3.5:4b"))).resolves.toEqual(reference("qwen3.5:4b"));
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_load_model", { model: "qwen3.5:4b", verify: false });
  });
});

describe("Ollama engine adapter", () => {
  beforeEach(() => {
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "assistant_desktop_ollama_status") return nativeStatus({ version: "0.40.2", models: ["qwen3.5:4b", copy] });
      if (command === "assistant_desktop_ollama_models") {
        return [{ model: "qwen3.5:4b", installedBytes: 3_400_000_000, quantization: "Q4_K_M", contextTokens: null }];
      }
      return undefined;
    });
  });

  it("publishes installed source tags and what needs a newer engine", async () => {
    const catalog = await loadLocalModelCatalog({ deviceId: "windows" });
    expect(catalog.connections[0]?.models.filter(model => model.ready).map(model => model.model)).toEqual(["qwen3.5:4b"]);
    const variants = catalog.engines?.[0]?.families.flatMap(family => family.variants) ?? [];
    expect(variants.find(variant => variant.model === "qwen3.5:4b"))
      .toMatchObject({ status: "installed", quantization: "Q4_K_M", installedBytes: 3_400_000_000 });
    expect(variants.find(variant => variant.model === "qwen4:35b-a3b")?.status).toBe("needs-engine-update");
    expect(variants.some(variant => variant.model === copy)).toBe(false);
  });

  it("loads with keep-alive and names the source tag for Hermes", async () => {
    await expect(ollamaEngine.load("qwen3.5:4b", { keepAliveSeconds: 600 })).resolves.toEqual(reference("qwen3.5:4b"));
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_load_model",
      { model: "qwen3.5:4b", verify: false, keepAliveSeconds: 600 });
    await expect(ollamaEngine.load("qwen3.5:4b", { gpuLayers: 1 })).rejects.toThrow("GPU memory cap");
  });
});

it("updates a selected managed engine before pulling and verifies before exposing the model", async () => {
  let version = "0.40.2", downloaded = false;
  native.invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "assistant_desktop_ollama_status": return nativeStatus({ version, models: downloaded ? [inkling] : [], status: downloaded ? "ready" : "available" });
      case "assistant_desktop_runtime_installations": return [{ runtime: "ollama", selected: { ownership: "managed" } }];
      case "assistant_desktop_managed_ollama_update": version = "0.40.19"; return "Updated";
      case "assistant_desktop_ollama_pull":
        expect(version).toBe("0.40.19");
        downloaded = true;
        return;
      case "assistant_desktop_ollama_load_model":
        expect(downloaded).toBe(true);
        return;
      default: throw new Error(command);
    }
  });
  await expect(setupOllamaModel(inkling, () => undefined)).resolves.toBe(inkling);
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_load_model", { model: inkling, verify: true });
});
