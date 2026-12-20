// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));

import { nativePermissionRequestId, TauriHermesHarnessAdapter } from "../src/tauriBridge.js";

afterEach(() => {
  native.invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it("keeps reused Hermes RPC ids unique in history and responds with the raw id", async () => {
  const first = nativePermissionRequestId("prompt-one", { id: 0 });
  const second = nativePermissionRequestId("prompt-two", { id: 0 });
  expect(first).toBe("prompt-one:0");
  expect(second).toBe("prompt-two:0");
  expect(first).not.toBe(second);

  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  native.invoke.mockResolvedValue(undefined);
  const adapter = new TauriHermesHarnessAdapter(() => "qwen3.5:0.8b");
  await adapter.respondToPermission(second, { outcome: "selected", optionId: "deny_once" });
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_harness_respond_permission", {
    requestId: 0,
    promptRequestId: "prompt-two",
    decision: { outcome: "selected", optionId: "deny_once" },
  });
});

it.each(["0", ":0", "prompt:00", "prompt:NaN"])("rejects unscoped or malformed permission id %s", async (requestId) => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const adapter = new TauriHermesHarnessAdapter(() => "fixture-model");
  await expect(adapter.respondToPermission(requestId, { outcome: "cancelled" })).rejects.toThrow();
  expect(native.invoke).not.toHaveBeenCalled();
});

it.each([
  [{ outcome: "selected", optionId: "allow_once" }, "once"],
  [{ outcome: "selected", optionId: "allow_session" }, "session"],
  [{ outcome: "selected", optionId: "allow_always" }, "always"],
  [{ outcome: "selected", optionId: "deny_once" }, "deny"],
  [{ outcome: "cancelled" }, "deny"],
] as const)("answers a delivery-bound native permission with %s", async (decision, choice) => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const deliveryId = "a".repeat(64);
  const nativeRequestId = "srq-0123456789ab";
  const requestId = `hermes-native-work-v1:${deliveryId}:${nativeRequestId}`;
  expect(nativePermissionRequestId(`bot:${deliveryId}`, { id: requestId, params: { nativeWorkDeliveryId: deliveryId } })).toBe(requestId);
  expect(() => nativePermissionRequestId("another-run", { id: requestId, params: { nativeWorkDeliveryId: deliveryId } })).toThrow(/belong/);
  const adapter = new TauriHermesHarnessAdapter(() => undefined);
  native.invoke.mockResolvedValue({ deliveryId, status: "answered", resolved: true });
  await adapter.respondToPermission(requestId, decision);
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("assistant_desktop_hermes_management_request", {
    method: "POST", path: "/assistant/native/work", profile: null, idempotencyKey: null,
    body: { version: 1, operation: "answer", deliveryId, nativeRequestId, result: { choice } },
  });
});

it("does not claim settlement of an expired or foreign native permission", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const deliveryId = "b".repeat(64);
  const requestId = `hermes-native-work-v1:${deliveryId}:srq-0123456789ab`;
  const adapter = new TauriHermesHarnessAdapter(() => undefined);
  await expect(adapter.respondToPermission(requestId, { outcome: "selected", optionId: "allow_forever" })).rejects.toThrow(/offered approval choice/);
  expect(native.invoke).not.toHaveBeenCalled();
  for (const result of [{ deliveryId, status: "expired", resolved: false },
    { deliveryId: "c".repeat(64), status: "answered", resolved: true }]) {
    native.invoke.mockResolvedValue(result);
    await expect(adapter.respondToPermission(requestId, { outcome: "selected", optionId: "allow_once" })).rejects.toThrow(/not confirm/);
  }
});
