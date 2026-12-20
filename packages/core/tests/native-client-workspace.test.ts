import { describe, expect, it, vi } from "vitest";
import { createNativeClientWorkspace } from "../src/conversation.js";

describe("shared native client workspace", () => {
  it("saves and restores only this device's intent through an injected transport", async () => {
    const intent = { drafts: { chat: "offline" }, outbox: [] };
    const invoke = vi.fn(async (request: { type: string }) => ({ payload: request.type === "load_client_workspace_state"
      ? { status: "ready", intent } : { stored: true, intentStored: true } }));
    const binding = createNativeClientWorkspace(invoke).bind("sender", "epoch-1");
    await binding.controllerPersistence.persistClientIntent({ reason: "outbox_enqueued", commandId: "command-1", intent });
    expect(invoke).toHaveBeenLastCalledWith({ type: "save_client_workspace_intent",
      host_device_id: "sender", host_epoch: "epoch-1", intent });
    const hydrated = await binding.hydrate();
    expect(hydrated.store.intentSnapshot().drafts).toEqual(intent.drafts);
    invoke.mockImplementation(async () => ({ payload: { stored: false, intentStored: false } }));
    await expect(binding.controllerPersistence.persistClientIntent({ reason: "outbox_enqueued", commandId: "command-1", intent }))
      .rejects.toThrow(/durably stored/);
    await expect(createNativeClientWorkspace(async () => null).bind("sender", "epoch").hydrate()).rejects.toThrow(/unavailable/);
  });
});
