// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));

import { createTauriHermesManagementAdapter, TauriHermesHarnessAdapter } from "../src/tauriBridge.js";

afterEach(() => {
  native.invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it.each(["companion", "models"])("reads %s settings without applying the UI model default", async operation => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  native.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "assistant_desktop_harness_start") {
      if (args?.selectedModel !== undefined) throw new Error("A status read attempted to replace the configured model");
      return;
    }
    if (command === "assistant_desktop_hermes_management_request") return { status: "ok", enabled: false };
    throw new Error(`Unexpected native command: ${command}`);
  });
  const adapter = new TauriHermesHarnessAdapter(() => "unselected-ui-default");
  const result = operation === "companion" ? adapter.companionStatus() : adapter.manageModels({ operation: "status" });
  await expect(result).resolves.toMatchObject({ status: "ok" });
});

it("keeps an existing profile model when the native owner rejects a change", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const revision = `sha256:${"a".repeat(64)}`;
  const modelStatus = {
    supported: true, provider: "ollama", profileRevision: revision,
    selectedModel: "qwen3.5:0.8b", availableModels: ["qwen3.5:0.8b"],
  };
  const model = "@cf/google/gemma-4-26b-a4b-it";
  native.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "assistant_desktop_harness_start" && args?.selectedModel === undefined) return;
    if (command === "assistant_desktop_hermes_management_request" && args?.path === "/assistant/models/control") {
      const body = args.body as Record<string, unknown>;
      if (body.operation === "profile_model_status" && body.profileId === "assistant-companion") {
        return { status: "ok", modelStatus };
      }
      if (body.operation === "profile_model_configure") {
        expect(body).toEqual({
          operation: "profile_model_configure", profileId: "assistant-companion",
          connectionId: "cloudflare", model, expectedRevision: revision,
        });
        return { status: "unavailable", reason: "Hermes rejected model" };
      }
    }
    throw new Error(`Unexpected native command: ${command}`);
  });
  const adapter = createTauriHermesManagementAdapter({
    hostDeviceId: "desktop", version: "0.21.6", selectedModel: () => "unselected-ui-default",
  });
  await expect(adapter.configureModel("assistant-companion", "cloudflare", model, revision)).rejects.toThrow("Hermes rejected model");
  await expect(adapter.modelStatus("assistant-companion")).resolves.toMatchObject(modelStatus);
});

it("downloads and loads a chosen Ollama model and saves its own tag on the profile", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const revision = `sha256:${"b".repeat(64)}`;
  const model = "hf.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB:Q4_K_M";
  const copy = "avatar-hf-co-nvidia-NVIDIA-Nemotron-3-5-Bolt-E4B-4GB-Q4_K_M:139e7d57c1c3-g20";
  let installed = false;
  const saved: Record<string, unknown>[] = [];
  native.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "assistant_desktop_ollama_status") return {
      installed: true, serverReachable: true, status: installed ? "ready" : "missing_model",
      models: installed ? [model] : [], selectedModel: model, recommendedModel: "qwen3.5:0.8b",
    };
    if (command === "assistant_desktop_ollama_pull") { installed = true; return; }
    if (command === "assistant_desktop_ollama_load_model") return;
    if (command === "assistant_desktop_harness_start") return;
    if (command === "assistant_desktop_hermes_management_request" && args?.path === "/assistant/models/control") {
      const body = args.body as Record<string, unknown>;
      if (body.operation === "profile_model_configure") {
        saved.push(body);
        return { status: "ok", modelStatus: { supported: true, provider: "ollama", profileRevision: revision,
          selectedModel: model, availableModels: [model, copy] } };
      }
    }
    throw new Error(`Unexpected native command: ${command}`);
  });
  const adapter = createTauriHermesManagementAdapter({ hostDeviceId: "desktop", version: "0.21.6" });
  const status = await adapter.configureModel("assistant-companion", "ollama", model, revision);
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_pull", { model });
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_load_model", { model, verify: false });
  expect(saved).toEqual([{ operation: "profile_model_configure", profileId: "assistant-companion", connectionId: "ollama",
    model, expectedRevision: revision }]);
  // An unselected Avatar copy is not offered as a model.
  expect(status).toMatchObject({ selectedModel: model, availableModels: [model] });
});
