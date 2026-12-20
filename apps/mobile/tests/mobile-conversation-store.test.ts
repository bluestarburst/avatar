import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import {
  hasNativeMobileConversationWorkspaceStore,
  loadMobileConversationWorkspaceState,
  saveMobileConversationWorkspaceIntent,
} from "../src/mobileConversationStore.js";

describe("mobile conversation workspace persistence", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "__TAURI_INTERNALS__");
  });

  it("distinguishes the browser fallback from an available native durability bridge", () => {
    expect(hasNativeMobileConversationWorkspaceStore()).toBe(true);
    Reflect.deleteProperty(globalThis, "__TAURI_INTERNALS__");
    expect(hasNativeMobileConversationWorkspaceStore()).toBe(false);
  });

  it("saves and loads this device's intent with typed host and epoch isolated requests", async () => {
    const intent = { activeConversationId: "conversation-1", drafts: { "conversation-1": "local draft" }, outbox: [] };
    invokeMock.mockResolvedValueOnce({ payload: { status: "ready", intent } });
    await expect(loadMobileConversationWorkspaceState("desktop-1", "epoch-1")).resolves.toEqual({ status: "ready", intent });
    expect(invokeMock).toHaveBeenLastCalledWith("assistant_mobile_conversation_workspace", {
      request: { type: "load_client_workspace_state", host_device_id: "desktop-1", host_epoch: "epoch-1" },
    });
    invokeMock.mockResolvedValueOnce({ payload: { stored: true, intentStored: true } });
    await expect(saveMobileConversationWorkspaceIntent("desktop-1", "epoch-1", intent))
      .resolves.toEqual({ stored: true, intentStored: true });
    expect(invokeMock).toHaveBeenLastCalledWith("assistant_mobile_conversation_workspace", {
      request: { type: "save_client_workspace_intent", host_device_id: "desktop-1", host_epoch: "epoch-1", intent },
    });
  });
});
