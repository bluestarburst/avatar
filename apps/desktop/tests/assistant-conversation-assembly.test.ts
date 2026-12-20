import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessAdapter, HarnessEvent } from "@assistant/adapters";
import { ConversationWorkspaceController, createPairingIdentity, InMemoryExecutorStore, type PairedDeviceRecord } from "@assistant/core/conversation";
import { createAssistantPresentation } from "@assistant/core/presentation";
import { createAssistantConversationAssembly, type AssistantConversationAssembly } from "../src/assistantConversationAssembly.js";
import { ConversationHostService } from "../src/conversationHostService.js";

import { chatRow, registerLog, replicate, TurnLog } from "./support/turnLog.js";
function harness() {
  return {
    metadata: { id: "hermes-assembly", capabilities: { sessionLoad: true } },
    start: vi.fn(async () => undefined),
    doctor: vi.fn(async () => ({ ready: true, installed: true, missingSetup: [] })),
    createSession: vi.fn(async () => "session"),
    loadSession: vi.fn(async (sessionId: string) => ({ sessionId })),
    prompt: vi.fn(async function* (sessionId: string, input: { requestId: string; text: string }): AsyncIterable<HarnessEvent> {
      yield { kind: "complete", sessionId, requestId: input.requestId, text: `reply:${input.text}` };
    }),
    stop: vi.fn(async () => undefined),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("existing Assistant conversation assembly", () => {

  it("shares one writer between two renderer subscriptions and a signed remote controller", async () => {
    const identity = await createPairingIdentity("assembly-host");
    const phoneIdentity = await createPairingIdentity("assembly-phone");
    const repository = new InMemoryExecutorStore();
    const adapter = harness();
    const initialize = vi.spyOn(ConversationHostService.prototype, "initialize");
    const now = new Date();
    const pairing: PairedDeviceRecord = {
      deviceId: phoneIdentity.deviceId, hostDeviceId: identity.deviceId, pairingEpoch: "pairing",
      signingPublicKey: JSON.stringify(phoneIdentity.publicKey), pairedAt: now.toISOString(),
    };
    let phone: ConversationWorkspaceController | undefined;
    let assembly: AssistantConversationAssembly | undefined;
    const log = new TurnLog({}, identity.deviceId);
    log.repository = repository;
    assembly = await createAssistantConversationAssembly({
      service: {
        hostDeviceId: identity.deviceId, repository, harness: adapter as unknown as HarnessAdapter, replicatedExecution: log.execution,
        onCommitted: async (conversationId, cursor) => {
          await assembly?.protocol.publishCommitted(conversationId, cursor);
          await assembly?.controller.refresh();
        },
        onStream: async (event) => {
          assembly?.controller.applyStream(event);
          await assembly?.protocol.publishStream(event);
        },
      },
      protocol: {
        hostIdentity: identity, getPairedDevice: async () => pairing, listPairedDevices: async () => [pairing],
        send: async (envelope) => { await phone?.receive(envelope, identity.deviceId); },
      },
      readLog: log.readLog,
    });
    const owner = assembly;
    registerLog(owner.service, log);
    phone = new ConversationWorkspaceController({
      identity: phoneIdentity, hostDeviceId: identity.deviceId, hostSigningPublicKey: identity.publicKey,
      hostEpoch: owner.service.workspaceMetadata!.hostEpoch, pairingEpoch: pairing.pairingEpoch!,
      transport: { send: (envelope) => owner.protocol.handleEnvelope(envelope) },
    });
    const firstWindow = vi.fn();
    const secondWindow = vi.fn();
    const unmountFirst = owner.presentation.subscribe(firstWindow);
    const unmountSecond = owner.presentation.subscribe(secondWindow);
    const { conversationId } = await chatRow(owner.controller, owner.service, "Live assembly");
    unmountFirst();
    firstWindow.mockClear();
    await owner.presentation.dispatch({ kind: "submit_prompt", conversationId, text: "Local" });
    await owner.service.waitForIdle();
    expect(firstWindow).not.toHaveBeenCalled();
    expect(secondWindow).toHaveBeenCalled();
    expect(adapter.stop).not.toHaveBeenCalled();
    await replicate(phone, owner.service);
    await phone.selectConversation(conversationId);
    // The phone's prompt reaches the executor as a turn in the log, authored by the phone.
    log.accept({ commandId: "remote", subjectDigest: "b".repeat(64), conversationId, senderDeviceId: phoneIdentity.deviceId,
      userMessageId: "remote-user", assistantMessageId: "remote-assistant", runId: "remote-run", text: "Remote",
      harnessKind: "hermes", createdAtMs: Date.now() });
    await owner.service.waitForIdle();
    await replicate(phone, owner.service);
    expect(phone.getSnapshot().projections[conversationId]!.messages)
      .toEqual(owner.presentation.getSnapshot().workspace.projections[conversationId]!.messages);
    expect(adapter.prompt).toHaveBeenCalledTimes(2);
    expect(adapter.createSession).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledTimes(1);
    unmountSecond();
    await Promise.all([owner.dispose(), owner.dispose()]);
    expect(adapter.stop).toHaveBeenCalledTimes(1);
    await expect(owner.presentation.dispatch({ kind: "submit_prompt", conversationId, text: "After stop" })).rejects.toThrow("disposed");
  });

  it("cleans up a failed local projection initialization without replacing the original error", async () => {
    const identity = await createPairingIdentity("failed-assembly");
    const repository = new InMemoryExecutorStore();
    const adapter = harness();
    const failure = new Error("Projection unavailable");
    await expect(createAssistantConversationAssembly({
      service: { hostDeviceId: identity.deviceId, repository, harness: adapter as unknown as HarnessAdapter, replicatedExecution: new TurnLog({}, identity.deviceId).execution },
      protocol: { hostIdentity: identity, getPairedDevice: async () => undefined, listPairedDevices: async () => [], send: async () => undefined },
      readLog: async () => { throw failure; },
    })).rejects.toBe(failure);
    expect(adapter.stop).toHaveBeenCalledTimes(1);
  });

  it("rejects a mismatched host identity before starting a writer", async () => {
    const identity = await createPairingIdentity("different-identity");
    const adapter = harness();
    await expect(createAssistantConversationAssembly({
      service: { hostDeviceId: "host", repository: new InMemoryExecutorStore(), harness: adapter as unknown as HarnessAdapter },
      protocol: { hostIdentity: identity, getPairedDevice: async () => undefined, listPairedDevices: async () => [], send: async () => undefined },
      readLog: async () => [],
    })).rejects.toThrow("identity");
    expect(adapter.createSession).not.toHaveBeenCalled();
    expect(adapter.stop).not.toHaveBeenCalled();
  });
});
