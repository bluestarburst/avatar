// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
import { TauriHermesHarnessAdapter } from "../src/tauriBridge.js";
import type { MemoryControlRequest } from "@assistant/core/conversation";
beforeEach(() => Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true }));
afterEach(() => { native.invoke.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

it.each([
  { kind: "forget", memoryId: true },
  { kind: "correct", memoryId: "1", correction: null },
  { kind: "correct", memoryId: "1", correction: "x".repeat(16385) },
  { kind: "forget", memoryId: "1", extraEffect: true },
  { kind: "search", query: "query", limit: true },
])("rejects malformed memory controls before any native invocation", async request => {
  const adapter = new TauriHermesHarnessAdapter(() => "never-started-model");
  await expect(adapter.controlMemory(request as unknown as MemoryControlRequest)).rejects.toThrow();
  expect(native.invoke).not.toHaveBeenCalled();
});

it("normalizes existing read defaults and validates the provider response", async () => {
  native.invoke.mockResolvedValue({ malformed: "not a provider result" });
  const adapter = new TauriHermesHarnessAdapter(() => "never-started-model");
  await expect(adapter.controlMemory({ kind: "search", query: " query " })).rejects.toThrow();
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("assistant_desktop_harness_memory", { request: { kind: "search", query: "query", limit: 20 } });
});

it("preserves provider lookup uncertainty through the existing result contract", async () => {
  const result = {
    status: { providerId: "hermes.holographic", displayName: "Local memory", version: null,
      namespace: "assistant", health: "attention", capabilities: { search: true, inspect: true,
        correct: true, forget: true, pin: false, flush: true, export: false, restore: false },
      lastSuccessfulSyncAt: null, message: "The requested memory was not found in the provider's bounded listing; its absence has not been verified.",
      updatedAt: "2026-10-03T10:00:00Z" }, records: [], artifactId: null,
  };
  native.invoke.mockResolvedValue(result);
  const adapter = new TauriHermesHarnessAdapter(() => "never-started-model");
  expect(await adapter.controlMemory({ kind: "inspect", memoryId: "101" })).toEqual(result);
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("assistant_desktop_harness_memory", { request: { kind: "inspect", memoryId: "101" } });
});
