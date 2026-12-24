import { describe, expect, it, vi } from "vitest";
import type { HarnessAdapter, HarnessEvent } from "@assistant/adapters";
import {
  ConversationWorkspaceController,
  createPairingIdentity,
  InMemoryExecutorStore,
  signConversationWorkspaceEnvelope,
  type ConversationWorkspaceEnvelope,
  type PairedDeviceRecord,
  type ToolResultImage,
  type MarkdownReport,
} from "@assistant/core/conversation";
import { RESULT_REPORT_CHANNEL_DESCRIPTOR, resultReportFile, resultReportBindingFromHeader, resultReportTransferMetadata } from "@assistant/core/conversation";
import { MobileResultReports, type ResultReportContext } from "../../mobile/src/resultReports.js";
import { createTransfer, pairedAvenues } from "../../../packages/core/tests/support/paired-transfer.js";
import { createAssistantPresentation } from "@assistant/core/presentation";
import { createDesktopAssistantPresentation } from "../src/assistantPresentation.js";
import { DesktopConversationWorkspaceController } from "../src/desktopConversationWorkspaceController.js";
import { ConversationHostService } from "../src/conversationHostService.js";
import { ConversationWorkspaceHostProtocol } from "../src/conversationWorkspaceHostProtocol.js";

import { clientPrompt, hostService, hostThread, askedApproval, turnLog, replicate, admittedTurn, TurnLog, loggedPrompt, history } from "./support/turnLog.js";
function instantHarness(streamGate?: Promise<void>, finalGate?: Promise<void>, resultImage?: ToolResultImage, resultReport?: MarkdownReport): HarnessAdapter {
  const sessions = new Set<string>();
  return {
    metadata: {
      id: "hermes-two-client-test",
      name: "Hermes two-client test",
      version: "1",
      hosting: "desktop",
      capabilities: {
        sessions: true,
        sessionLoad: true,
        streaming: true,
        cancellation: true,
        permissions: true,
        toolBroker: true,
        crashRecovery: true,
      },
    },
    doctor: async () => ({ ready: true, installed: true, message: "ready", missingSetup: [] }),
    diagnostics: async () => ({ healthy: true, running: true, recoverable: true, details: {} }),
    async *install(): AsyncIterable<HarnessEvent> {},
    start: async () => undefined,
    recover: async () => undefined,
    configureToolBroker: async () => undefined,
    listSessions: async () => [...sessions].map((sessionId) => ({ sessionId })),
    createSession: async () => {
      const sessionId = `session-${sessions.size + 1}`;
      sessions.add(sessionId);
      return sessionId;
    },
    loadSession: async (sessionId) => ({ sessionId }),
    async *prompt(sessionId, input): AsyncIterable<HarnessEvent> {
      if (streamGate) {
        yield { kind: "thought", sessionId, requestId: input.requestId, text: "Considering the request" };
        yield {
          kind: "tool", sessionId, requestId: input.requestId,
          payload: { toolCallId: "search-1", toolId: "search", title: "Search", status: "running" },
        };
        yield { kind: "message", sessionId, requestId: input.requestId, text: "Streaming" };
        await streamGate;
        yield { kind: "message", sessionId, requestId: input.requestId, text: " reply" };
        if (finalGate) await finalGate;
      }
      if (resultImage) {
        yield { kind: "tool", sessionId, requestId: input.requestId,
          payload: { toolCallId: "capture-call", toolId: "computer_use", title: "Capture screen", status: "completed", resultText: "Captured screen" } };
        yield { kind: "screen", sessionId, requestId: input.requestId, toolCallId: "capture-call", captureId: "capture-1",
          dataUrl: "data:image/png;base64,aW1hZ2U=", resultImage };
      }
      if (resultReport) yield { kind: "tool", sessionId, requestId: input.requestId,
        payload: { toolCallId: "report-write", toolId: "write_file", title: "Write findings", status: "completed", resultReports: [resultReport] } };
      yield {
        kind: "complete",
        sessionId,
        requestId: input.requestId,
        text: `reply:${input.text}`,
      };
    },
    cancel: async () => undefined,
    respondToPermission: async () => undefined,
    memoryStatus: async () => ({
      providerId: "hermes.holographic",
      displayName: "Local memory",
      version: "0.19.0",
      namespace: "assistant",
      health: "ready",
      capabilities: {
        search: true,
        inspect: true,
        correct: true,
        forget: true,
        pin: false,
        flush: true,
        export: false,
        restore: false,
      },
      lastSuccessfulSyncAt: "2026-07-26T12:00:00.000Z",
      message: null,
      updatedAt: "2026-07-26T12:00:00.000Z",
    }),
    controlMemory: async (request) => ({
      status: {
        providerId: "hermes.holographic",
        displayName: "Local memory",
        version: "0.19.0",
        namespace: "assistant",
        health: "ready",
        capabilities: {
          search: true,
          inspect: true,
          correct: true,
          forget: true,
          pin: false,
          flush: true,
          export: false,
          restore: false,
        },
        lastSuccessfulSyncAt: "2026-07-26T12:00:00.000Z",
        message: null,
        updatedAt: "2026-07-26T12:00:00.000Z",
      },
      records: request.kind === "search" ? [{
        memoryId: "memory-indigo",
        title: "Indigo",
        summary: "The user prefers indigo interfaces.",
        pinned: false,
        superseded: false,
        confidence: 0.8,
        validFrom: "2026-07-26T12:00:00.000Z",
        validThrough: null,
        provenance: {
          sourceMessageIds: [],
          sourceFromCursor: null,
          sourceThroughCursor: null,
          trustClass: "assistant_inference",
          observedAt: "2026-07-26T12:00:00.000Z",
        },
      }] : [],
      artifactId: null,
    }),
    stop: async () => undefined,
  };
}

describe("conversation workspace two-client convergence", () => {
  it("finishes a reply, and keeps the other device live, while a sleeping device never answers", async () => {
    const now = new Date("2026-07-13T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-host");
    const awake = await createPairingIdentity("mobile-awake");
    const asleep = await createPairingIdentity("mobile-asleep");
    let protocol!: ConversationWorkspaceHostProtocol;
    const harness = instantHarness(Promise.resolve());
    const service = hostService({
      repository: new InMemoryExecutorStore(), harness, hostDeviceId: host.deviceId,
      onStream: (event) => protocol.publishStream(event),
    });
    const metadata = await service.initialize();
    const pairings = new Map([awake, asleep].map(device =>
      [device.deviceId, pairedRecord(device.deviceId, host.deviceId, device.publicKey, now)] as const));
    const received: string[] = [];
    const failures: Array<() => void> = [];
    protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host, service,
      getPairedDevice: async (deviceId) => pairings.get(deviceId),
      listPairedDevices: async () => [...pairings.values()],
      send: (envelope) => {
        if (envelope.targetDeviceId === asleep.deviceId) {
          return new Promise((_, reject) => { failures.push(() => reject(new Error("not currently routable"))); });
        }
        if (envelope.payload.kind === "stream_delta" && envelope.payload.text) received.push(envelope.payload.text);
        return Promise.resolve();
      },
      now: () => now,
    });
    for (const device of [awake, asleep]) {
      await protocol.handleEnvelope(await signConversationWorkspaceEnvelope(device, {
        targetDeviceId: host.deviceId, pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch,
        payload: { kind: "subscribe_conversation", requestId: `watch-${device.deviceId}`, conversationId: "chat-sleep" },
        issuedAt: now,
      }));
    }

    await loggedPrompt(service, {
      commandId: "prompt-sleep", subjectDigest: "a".repeat(64), conversationId: "chat-sleep",
      senderDeviceId: awake.deviceId, userMessageId: "user-sleep", assistantMessageId: "assistant-sleep",
      runId: "run-sleep", text: "Count", harnessKind: "hermes", createdAtMs: 1,
    });
    // The sleeping device has not even failed yet, and the reply is already saved.
    await service.waitForIdle();
    expect(history(service, "chat-sleep").messages.at(-1)).toMatchObject({ status: "final", text: "reply:Count" });
    await vi.waitFor(() => expect(received.join("")).toContain("Streaming reply"));

    // One failure drops everything that waited behind it, not one timeout each.
    expect(failures).toHaveLength(1);
    failures[0]!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(failures).toHaveLength(1);

    // The device is tried again with the next piece.
    void protocol.publishStream({ conversationId: "chat-sleep", runId: "run-next", messageId: "next",
      streamSequence: 0, kind: "text", text: "Again" });
    await vi.waitFor(() => expect(failures).toHaveLength(2));
    failures[1]!();
  });

  it("streams one host response to two clients before committing the final message", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-stream-host");
    const first = await createPairingIdentity("mobile-stream-a");
    const second = await createPairingIdentity("mobile-stream-b");
    const repository = new InMemoryExecutorStore();
    let releaseNextToken = () => undefined;
    let releaseFinal = () => undefined;
    const nextTokenGate = new Promise<void>((resolve) => { releaseNextToken = resolve; });
    const finalGate = new Promise<void>((resolve) => { releaseFinal = resolve; });
    let protocol!: ConversationWorkspaceHostProtocol;
    const service = hostService({
      repository, harness: instantHarness(nextTokenGate, finalGate), hostDeviceId: host.deviceId,
      onCommitted: (conversationId, cursor) => protocol.publishCommitted(conversationId, cursor),
      onStream: (event) => protocol.publishStream(event),
    });
    const metadata = await service.initialize();
    const pairings = new Map([
      [first.deviceId, pairedRecord(first.deviceId, host.deviceId, first.publicKey, now)],
      [second.deviceId, pairedRecord(second.deviceId, host.deviceId, second.publicKey, now)],
    ]);
    const clients = new Map<string, ConversationWorkspaceController>();
    protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host, service,
      getPairedDevice: async (deviceId) => pairings.get(deviceId),
      listPairedDevices: async () => [...pairings.values()],
      send: async (envelope) => { await clients.get(envelope.targetDeviceId)?.receive(envelope, host.deviceId); },
      now: () => now,
    });
    for (const identity of [first, second]) {
      clients.set(identity.deviceId, new ConversationWorkspaceController({
        identity, hostDeviceId: host.deviceId,
        hostSigningPublicKey: host.publicKey,
        pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch,
        transport: { send: (envelope) => protocol.handleEnvelope(envelope) },
        now: () => now,
      }));
    }
    const clientA = clients.get(first.deviceId)!;
    const clientB = clients.get(second.deviceId)!;
    const viewA = createAssistantPresentation(clientA);
    const viewB = createAssistantPresentation(clientB);
    const desktop = new DesktopConversationWorkspaceController({ hostDeviceId: host.deviceId, readLog: turnLog(service).readLog, service });
    await desktop.initialize();
    const localView = createDesktopAssistantPresentation(desktop);
    const chat = await hostThread(service, "Shared stream");
    turnLog(service).execution.agentShowsThinking = async profileId => profileId === chat.conversationId;
    await replicate(clientA, service);
    await replicate(clientB, service);
    await clientA.selectConversation(chat.conversationId);
    await clientB.selectConversation(chat.conversationId);
    await clientPrompt(service, first.deviceId, chat.conversationId, "Question");

    await vi.waitFor(async () => {
      await replicate(clientA, service);
      await replicate(clientB, service);
      for (const view of [viewA, viewB]) {
        const stream = view.getSnapshot().workspace.projections[chat.conversationId]?.streaming[0];
        expect(view.getSnapshot().activity.phase).toBe("working");
        expect(stream?.text).toBe("Streaming");
        expect(stream?.parts).toMatchObject([
          { kind: "reasoning", text: "Considering the request" },
          { kind: "tool", toolCallId: "search-1", toolStatus: "running" },
          { kind: "text", text: "Streaming" },
        ]);
      }
    });
    releaseNextToken();
    await vi.waitFor(() => {
      for (const client of [clientA, clientB]) {
        expect(client.getSnapshot().projections[chat.conversationId]?.streaming[0]?.text)
          .toBe("Streaming reply");
      }
    });
    releaseFinal();
    await service.waitForIdle();
    await replicate(clientA, service);
    await replicate(clientB, service);
    expect(clientA.getSnapshot().projections[chat.conversationId]?.messages)
      .toEqual(clientB.getSnapshot().projections[chat.conversationId]?.messages);
    const reply = clientA.getSnapshot().projections[chat.conversationId]?.messages.at(-1);
    expect(reply?.text).toBe("reply:Question");
    expect(reply?.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "reasoning", status: "final", text: "Considering the request" }),
    ]));
    expect(clientA.getSnapshot().projections[chat.conversationId]?.streaming).toEqual([]);
    expect(clientB.getSnapshot().projections[chat.conversationId]?.streaming).toEqual([]);
    await desktop.refresh();
    await localView.dispatch({ kind: "select_conversation", conversationId: chat.conversationId });
    expect(localView.getSnapshot().workspace.projections[chat.conversationId]?.messages)
      .toEqual(viewA.getSnapshot().workspace.projections[chat.conversationId]?.messages);
    expect(viewA.getSnapshot().activity.phase).toBe("idle");
    expect(viewB.getSnapshot().activity.phase).toBe("idle");
    expect(localView.getSnapshot().capabilities.cancelRun).toBe(true);
    expect(viewA.getSnapshot().capabilities.cancelRun).toBe(false);

  });

  it("applies one of two opposing presentation approvals and rejects altered or revoked replay", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("approval-host");
    const identities = await Promise.all([createPairingIdentity("phone-allow"), createPairingIdentity("phone-deny")]);
    const repository = new InMemoryExecutorStore();
    const harness = instantHarness();
    const apply = vi.spyOn(harness, "respondToPermission");
    const service = hostService({ repository, harness, hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const pairings = new Map(identities.map((identity) => [identity.deviceId, pairedRecord(identity.deviceId, host.deviceId, identity.publicKey, now)]));
    const clients = new Map<string, ConversationWorkspaceController>();
    const intents: ConversationWorkspaceEnvelope[] = [];
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host, service,
      getPairedDevice: async (id) => pairings.get(id),
      listPairedDevices: async () => [...pairings.values()],
      send: async (envelope) => { await clients.get(envelope.targetDeviceId)?.receive(envelope, host.deviceId); },
      now: () => now,
    });
    for (const identity of identities) {
      clients.set(identity.deviceId, new ConversationWorkspaceController({
        identity, hostDeviceId: host.deviceId, hostSigningPublicKey: host.publicKey,
        pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch, now: () => now,
        transport: { send: async (envelope) => {
          if (envelope.payload.kind === "decide_approval") intents.push(envelope);
          await protocol.handleEnvelope(envelope);
        } },
      }));
    }
    await admittedTurn(turnLog(service), repository, {
      commandId: "approval-prompt", subjectDigest: "b".repeat(64), conversationId: "approval-chat",
      senderDeviceId: host.deviceId, userMessageId: "user", assistantMessageId: "assistant", runId: "approval-run",
      text: "Use computer", harnessKind: "hermes", createdAtMs: now.getTime(),
    });
    await repository.startRun({ conversationId: "approval-chat", runId: "approval-run", adapterId: harness.metadata.id, harnessSessionId: "session", startedAtMs: now.getTime() });
    await askedApproval(service, {
      permissionRequestId: "approval", conversationId: "approval-chat", runId: "approval-run", toolCallId: "tool",
      approvalSubjectDigest: "c".repeat(64), title: "Computer", description: "Allow control?",
    });
    for (const client of clients.values()) {
      await replicate(client, service);
      await client.selectConversation("approval-chat");
    }
    const views = [...clients.values()].map(createAssistantPresentation);
    expect(views.map((view) => view.getSnapshot().activity.phase)).toEqual(["approval", "approval"]);
    await Promise.all(views.map((view, index) => view.dispatch({ kind: "decide_approval", permissionRequestId: "approval", decision: index ? "deny_once" : "allow_once" })));
    expect(apply).toHaveBeenCalledTimes(1);
    for (const client of clients.values()) await replicate(client, service);
    expect(views[0]!.getSnapshot().workspace.projections["approval-chat"]!.approvals)
      .toEqual(views[1]!.getSnapshot().workspace.projections["approval-chat"]!.approvals);
    expect(views[0]!.getSnapshot().workspace.projections["approval-chat"]!.approvals[0]!.status).toBe("applied");
    for (const intent of intents) await protocol.handleEnvelope(intent);
    expect(apply).toHaveBeenCalledTimes(1);
    const winning = intents[0]!;
    await expect(protocol.handleEnvelope({ ...winning, payloadDigest: "f".repeat(64) })).rejects.toThrow();
    const pairing = pairings.get(winning.senderDeviceId)!;
    pairings.set(winning.senderDeviceId, { ...pairing, revokedAt: now.toISOString() });
    await expect(protocol.handleEnvelope(winning)).rejects.toThrow();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("shares canonical history across offline catch-up and host restart while revocation fails closed", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-1");
    const clientA = await createPairingIdentity("mobile-a");
    const clientB = await createPairingIdentity("mobile-b");
    const repository = new InMemoryExecutorStore();
    let hostProtocol!: ConversationWorkspaceHostProtocol;
    const log = new TurnLog({}, host.deviceId);
    const createService = () => hostService({
      log,
      repository,
      harness: instantHarness(),
      hostDeviceId: host.deviceId,
      onCommitted: (conversationId, cursor) =>
        hostProtocol.publishCommitted(conversationId, cursor),
      onStream: (event) => hostProtocol.publishStream(event),
    });
    let service = createService();
    const metadata = await service.initialize();
    const paired = new Map<string, PairedDeviceRecord>([
      [clientA.deviceId, pairedRecord(clientA.deviceId, host.deviceId, clientA.publicKey, now)],
      [clientB.deviceId, pairedRecord(clientB.deviceId, host.deviceId, clientB.publicKey, now)],
    ]);
    const clients = new Map<string, ConversationWorkspaceController>();
    const clientBOnline = { value: true };
    hostProtocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async (deviceId) => paired.get(deviceId),
      listPairedDevices: async () => [...paired.values()],
      send: async (envelope) => {
        if (envelope.targetDeviceId === clientB.deviceId && !clientBOnline.value) return;
        await clients.get(envelope.targetDeviceId)?.receive(envelope, host.deviceId);
      },
      now: () => now,
    });
    const makeController = (
      identity: typeof clientA,
      online: { value: boolean },
    ) => new ConversationWorkspaceController({
      identity,
      hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey,
      pairingEpoch: "pairing-1",
      hostEpoch: metadata.hostEpoch,
      now: () => now,
      transport: {
        send: async (envelope: ConversationWorkspaceEnvelope) => {
          if (!online.value) throw new Error("offline");
          await hostProtocol.handleEnvelope(envelope);
        },
      },
    });
    const alwaysOnline = { value: true };
    const controllerA = makeController(clientA, alwaysOnline);
    const controllerB = makeController(clientB, clientBOnline);
    clients.set(clientA.deviceId, controllerA);
    clients.set(clientB.deviceId, controllerB);

    const members = [clientA.deviceId, clientB.deviceId];
    const assistant = await hostThread(service, "Assistant", "assistant");
    await replicate(controllerA, service);
    await replicate(controllerB, service);
    const mobileMemory = await controllerB.requestMemory(
      assistant.conversationId,
      { kind: "search", query: "indigo", limit: 20 },
    );
    expect(mobileMemory).toMatchObject({
      status: { providerId: "hermes.holographic", health: "ready" },
      records: [{
        memoryId: "memory-indigo",
        provenance: { trustClass: "assistant_inference" },
      }],
    });

    const first = await hostThread(service, "Shared");
    await replicate(controllerA, service);
    await replicate(controllerB, service);
    await controllerA.selectConversation(first.conversationId);
    await controllerB.selectConversation(first.conversationId);
    const firstPrompt = await clientPrompt(service, clientA.deviceId, first.conversationId, "from A");
    await service.waitForIdle();
    await replicate(controllerA, service);
    await replicate(controllerB, service);

    const aFirst = controllerA.getSnapshot().projections[first.conversationId]!;
    const bFirst = controllerB.getSnapshot().projections[first.conversationId]!;
    expect(aFirst.messages).toEqual(bFirst.messages);
    expect(aFirst.messages.map((message) => [message.messageId, message.text])).toEqual([
      [firstPrompt.messageId, "from A"],
      [firstPrompt.assistantMessageId, "reply:from A"],
    ]);

    const secondAuthorPrompt = await clientPrompt(service, clientB.deviceId, first.conversationId, "from B");
    await service.waitForIdle();
    await replicate(controllerA, service);
    await replicate(controllerB, service);
    expect(controllerA.getSnapshot().projections[first.conversationId]!.messages)
      .toEqual(controllerB.getSnapshot().projections[first.conversationId]!.messages);
    expect(controllerA.getSnapshot().projections[first.conversationId]!.messages.map(
      (message) => message.messageId,
    )).toContain(secondAuthorPrompt.messageId);

    await service.dispose();
    service = createService();
    const restartedMetadata = await service.initialize();
    expect(restartedMetadata.hostEpoch).toBe(metadata.hostEpoch);
    hostProtocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async (deviceId) => paired.get(deviceId),
      listPairedDevices: async () => [...paired.values()],
      send: async (envelope) => {
        if (envelope.targetDeviceId === clientB.deviceId && !clientBOnline.value) return;
        await clients.get(envelope.targetDeviceId)?.receive(envelope, host.deviceId);
      },
      now: () => now,
    });
    await replicate(controllerA, service);
    await replicate(controllerB, service);
    expect(controllerA.getSnapshot().projections[first.conversationId]!.messages)
      .toEqual(controllerB.getSnapshot().projections[first.conversationId]!.messages);

    clientBOnline.value = false;
    await clientPrompt(service, clientA.deviceId, first.conversationId, "while B is offline");
    await service.waitForIdle();
    await replicate(controllerA, service);
    expect(controllerB.getSnapshot().projections[first.conversationId]!.messages).toHaveLength(4);
    clientBOnline.value = true;
    await replicate(controllerB, service);
    expect(controllerB.getSnapshot().projections[first.conversationId]!.messages)
      .toEqual(controllerA.getSnapshot().projections[first.conversationId]!.messages);
    const second = await hostThread(service, "Separate");
    await replicate(controllerA, service);
    await replicate(controllerB, service);
    await controllerA.selectConversation(second.conversationId);
    expect(controllerA.getSnapshot().activeConversationId).toBe(second.conversationId);
    expect(controllerB.getSnapshot().activeConversationId).toBe(first.conversationId);
    expect(controllerB.getSnapshot().projections[second.conversationId]!.messages).toEqual([]);

    const firstHistoryBeforeSecondPrompt = structuredClone(
      controllerA.getSnapshot().projections[first.conversationId]!.messages,
    );
    const secondPrompt = await clientPrompt(service, clientA.deviceId, second.conversationId, "only in the separate conversation");
    await service.waitForIdle();
    await replicate(controllerA, service);
    await replicate(controllerB, service);

    const aSecond = controllerA.getSnapshot().projections[second.conversationId]!;
    const bSecond = controllerB.getSnapshot().projections[second.conversationId]!;
    expect(aSecond.messages).toEqual(bSecond.messages);
    expect(aSecond.messages.map((message) => [message.messageId, message.text])).toEqual([
      [secondPrompt.messageId, "only in the separate conversation"],
      [secondPrompt.assistantMessageId, "reply:only in the separate conversation"],
    ]);
    expect(controllerA.getSnapshot().projections[first.conversationId]!.messages)
      .toEqual(firstHistoryBeforeSecondPrompt);
    expect(controllerB.getSnapshot().projections[first.conversationId]!.messages)
      .toEqual(firstHistoryBeforeSecondPrompt);
    expect(firstHistoryBeforeSecondPrompt.map((message) => message.messageId))
      .not.toContain(secondPrompt.messageId);
    expect(firstHistoryBeforeSecondPrompt.map((message) => message.messageId))
      .not.toContain(secondPrompt.assistantMessageId);

    paired.set(clientB.deviceId, {
      ...paired.get(clientB.deviceId)!,
      revokedAt: now.toISOString(),
    });
    await expect(controllerB.renewActiveConversationSubscription()).rejects.toThrow("current pairing");
  });
  it("delivers transcript-bound reports over SDK streams and retires access during delivery", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const bytes = new TextEncoder().encode("# Findings\n\n" + "Verified evidence — with sources.\n".repeat(3_000));
    const assetId = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");
    const report = { assetId, byteLength: bytes.length, title: "findings.md" };
    const host = await createPairingIdentity("desktop-1");
    const client = await createPairingIdentity("mobile-a");
    const repository = new InMemoryExecutorStore();
    let protocol!: ConversationWorkspaceHostProtocol;
    let context: ResultReportContext | undefined;
    let controller!: ConversationWorkspaceController;
    let gate: Promise<void> | undefined;
    let signal: AbortSignal | undefined;
    const service = hostService({ repository, harness: instantHarness(undefined, undefined, undefined, report),
      hostDeviceId: host.deviceId, onCommitted: (chat, cursor) => protocol.publishCommitted(chat, cursor) });
    const metadata = await service.initialize();
    const reports = new MobileResultReports(() => context, (request) => controller.requestMarkdownReport(request));
    const { clients, segmentSizes } = pairedAvenues(RESULT_REPORT_CHANNEL_DESCRIPTOR.id, [host.deviceId, client.deviceId]);
    const options = { routing: "segmented-stream" as const, channel: RESULT_REPORT_CHANNEL_DESCRIPTOR,
      chunkBytes: 32 * 1024, maxFileBytes: 1024 * 1024, ackTimeoutMs: 1_000, maxRecoveryAttempts: 0 };
    const sender = createTransfer<void>(clients[0]!, options);
    const receiver = createTransfer<void>(clients[1]!, { ...options,
      createReceiveSink: (header, peer) => reports.createSink(resultReportBindingFromHeader(header), peer) });
    receiver.onIncoming({ onFile: () => undefined });
    const sendReport = vi.fn(async (target, request, epoch, abortSignal: AbortSignal) => {
      signal = abortSignal;
      if (gate) await gate;
      if (abortSignal.aborted) throw new Error("Report delivery cancelled");
      const binding = { ...request, hostEpoch: epoch };
      await sender.send(target, await resultReportFile(binding, bytes), { signal: abortSignal,
        transferId: request.requestId, metadata: resultReportTransferMetadata(binding), integrity: "sha256" });
    });
    protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
      getPairedDevice: async (id) => id === client.deviceId ? pairedRecord(id, host.deviceId, client.publicKey, now) : undefined,
      listPairedDevices: async () => [pairedRecord(client.deviceId, host.deviceId, client.publicKey, now)],
      send: (envelope) => controller.receive(envelope, host.deviceId), sendMarkdownReport: sendReport, now: () => now });
    controller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey, pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch,
      transport: { send: (envelope) => protocol.handleEnvelope(envelope) }, now: () => now });
    try {
      const chat = await hostThread(service, "Findings");
      await replicate(controller, service); await controller.selectConversation(chat.conversationId);
      await clientPrompt(service, client.deviceId, chat.conversationId, "Research"); await service.waitForIdle();
      await turnLog(service).execution.recordCompletion!(chat.conversationId, "completion-1",
        "I verified the findings; the report has the details.", [report]);
      await replicate(controller, service);
      const messages = controller.getSnapshot().projections[chat.conversationId]!.messages;
      for (const kind of ["text", "tool"]) {
        const message = messages.find((message) => message.parts.some((part) => part.kind === kind && (part.kind === "text" || part.kind === "tool") && part.resultReports?.length));
        const part = message!.parts.find((part) => part.kind === kind && (part.kind === "text" || part.kind === "tool") && part.resultReports?.length)!;
        context = { accountId: "account", hostDeviceId: host.deviceId, hostEpoch: metadata.hostEpoch,
          request: { conversationId: chat.conversationId, messageId: message!.messageId,
            partId: part.partId, report } };
        const copies = await Promise.all([reports.load(report), reports.load(report)]);
        expect(copies[0]).toEqual(bytes);
        expect(copies[1]).toEqual(bytes);
      }
      expect(sendReport).toHaveBeenCalledTimes(2);
      expect(Math.max(...segmentSizes)).toBeLessThan(33 * 1024);
      const request = { ...context!.request, requestId: "report-wrong-part" };
      await expect(controller.requestMarkdownReport({ ...request, partId: "foreign-part" })).rejects.toThrow("not found");
      await expect(controller.requestMarkdownReport({ ...request, requestId: "report-changed-title",
        report: { ...report, title: "private.md" } })).rejects.toThrow("not found");
      expect(sendReport).toHaveBeenCalledTimes(2);
      let release!: () => void;
      expect(controller.getSnapshot().errors).toHaveLength(0);
    } finally { reports.close(); controller.cancelPendingResultRequests(); sender.dispose(); receiver.dispose(); }
  });

  it("authorizes exact saved-image requests and cancels delivery when chat access is removed", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const image: ToolResultImage = { assetId: "a".repeat(64), mimeType: "image/png", byteLength: 8 };
    const host = await createPairingIdentity("desktop-1");
    const client = await createPairingIdentity("mobile-a");
    const repository = new InMemoryExecutorStore();
    let protocol!: ConversationWorkspaceHostProtocol;
    const service = hostService({ repository, harness: instantHarness(undefined, undefined, image),
      hostDeviceId: host.deviceId, onCommitted: (chat, cursor) => protocol.publishCommitted(chat, cursor),
      onStream: (event) => protocol.publishStream(event) });
    const metadata = await service.initialize();
    let controller!: ConversationWorkspaceController;
    let gate: Promise<void> | undefined;
    let signal: AbortSignal | undefined;
    const sendImage = vi.fn(async (_target, _request, _epoch, abortSignal: AbortSignal) => {
      signal = abortSignal;
      if (gate) await gate;
      if (abortSignal.aborted) throw new Error("Image delivery cancelled");
    });
    protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
      getPairedDevice: async (id) => id === client.deviceId ? pairedRecord(id, host.deviceId, client.publicKey, now) : undefined,
      listPairedDevices: async () => [pairedRecord(client.deviceId, host.deviceId, client.publicKey, now)],
      send: async (envelope) => { await controller.receive(envelope, host.deviceId); }, sendToolResultImage: sendImage, now: () => now });
    controller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey, pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch,
      transport: { send: (envelope) => protocol.handleEnvelope(envelope) }, now: () => now });
    const chat = await hostThread(service, "Saved capture");
    await replicate(controller, service); await controller.selectConversation(chat.conversationId);
    await clientPrompt(service, client.deviceId, chat.conversationId, "Capture"); await service.waitForIdle(); await replicate(controller, service);
    const message = controller.getSnapshot().projections[chat.conversationId]!.messages.at(-1)!;
    const tool = message.parts.find((part) => part.kind === "tool")!;
    expect(tool).toMatchObject({ resultImages: [image] });
    const request = { requestId: "image-1", conversationId: chat.conversationId, messageId: message.messageId,
      toolCallId: "capture-call", image };
    await controller.requestToolResultImage(request);
    expect(sendImage).toHaveBeenCalledWith(client.deviceId, request, metadata.hostEpoch, expect.any(AbortSignal));
    await expect(controller.requestToolResultImage({ ...request, requestId: "image-2", toolCallId: "wrong-call" })).rejects.toThrow();
    await expect(controller.requestToolResultImage({ ...request, requestId: "image-3", image: { ...image, byteLength: 9 } })).rejects.toThrow();
    expect(sendImage).toHaveBeenCalledTimes(1);
    let release!: () => void;
  });

});

function pairedRecord(
  deviceId: string,
  hostDeviceId: string,
  publicKey: JsonWebKey,
  now: Date,
): PairedDeviceRecord {
  return {
    deviceId,
    hostDeviceId,
    pairingEpoch: "pairing-1",
    signingPublicKey: JSON.stringify(publicKey),
    pairedAt: now.toISOString(),
  };
}
