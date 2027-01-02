import { describe, expect, it, vi } from "vitest";
import type {
  HarnessAdapter,
  HarnessDiagnostics,
  HarnessEvent,
  HarnessSession,
  HarnessStatus,
  PermissionDecision,
  SessionId,
  SessionOptions,
  ToolBrokerConfiguration,
} from "@assistant/adapters";
import {
  createPairingIdentity,
  conversationWorkspaceValueDigest,
  ConversationWorkspaceRepositoryError,
  InMemoryExecutorStore,
  signConversationWorkspaceEnvelope,
  verifyConversationWorkspaceEnvelope,
  type ConversationWorkspaceEnvelope,
  type PairedDeviceRecord,
  ConversationWorkspaceController,
  MessageSpeechReceiver, speechDigest, type MessageSpeechContext,
} from "@assistant/core/conversation";
import { speechWave } from "../../../packages/core/tests/fixtures/speech.js";
import { ConversationHostService } from "../src/conversationHostService.js";
import { ConversationRequestRateLimiter } from "../src/conversationRequestRateLimiter.js";
import { ConversationWorkspaceHostProtocol } from "../src/conversationWorkspaceHostProtocol.js";
import { localVoiceError, VOICE_CALL_FAILURE_MESSAGES, voiceCallFailureFromNative } from "../src/voiceCallFailure.js";

const trace = vi.hoisted(() => ({ invoke: vi.fn(async () => true) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: trace.invoke }));

import { hostService, loggedPrompt, askedApproval, replicate, admittedTurn, turnLog, history as readThread } from "./support/turnLog.js";
class InstantHarness implements HarnessAdapter {
  readonly metadata = {
    id: "hermes-test",
    name: "Hermes Test",
    version: "1",
    hosting: "desktop" as const,
    capabilities: {
      sessions: true,
      sessionLoad: true,
      streaming: true,
      cancellation: true,
      permissions: true,
      toolBroker: true,
      crashRecovery: true,
    },
  };
  private readonly sessions = new Set<string>();

  doctor(): Promise<HarnessStatus> {
    return Promise.resolve({ ready: true, installed: true, message: "ready", missingSetup: [] });
  }
  diagnostics(): Promise<HarnessDiagnostics> {
    return Promise.resolve({ healthy: true, running: true, recoverable: true, details: {} });
  }
  async *install(_signal: AbortSignal): AsyncIterable<HarnessEvent> {
    yield { kind: "install", step: "done", status: "success", message: "ready" };
  }
  start(): Promise<void> {
    return Promise.resolve();
  }
  recover(): Promise<void> {
    return Promise.resolve();
  }
  configureToolBroker(_configuration: ToolBrokerConfiguration): Promise<void> {
    return Promise.resolve();
  }
  listSessions(): Promise<HarnessSession[]> {
    return Promise.resolve([...this.sessions].map((sessionId) => ({ sessionId })));
  }
  createSession(_options: SessionOptions): Promise<SessionId> {
    const sessionId = `harness-${this.sessions.size + 1}`;
    this.sessions.add(sessionId);
    return Promise.resolve(sessionId);
  }
  loadSession(sessionId: SessionId): Promise<HarnessSession> {
    if (!this.sessions.has(sessionId)) return Promise.reject(new Error("missing"));
    return Promise.resolve({ sessionId });
  }
  async *prompt(
    sessionId: SessionId,
    input: { text: string; requestId: string },
    _signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    yield { kind: "message", sessionId, requestId: input.requestId, text: `reply:${input.text}` };
    yield { kind: "complete", sessionId, requestId: input.requestId, text: `reply:${input.text}` };
  }
  cancel(_requestId: string): Promise<void> {
    return Promise.resolve();
  }
  respondToPermission(_requestId: string, _decision: PermissionDecision): Promise<void> {
    return Promise.resolve();
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
}

class BlockingHarness extends InstantHarness {
  readonly order: string[] = [];
  private resolveStarted!: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.resolveStarted = resolve;
  });

  override async *prompt(
    sessionId: SessionId,
    input: { text: string; requestId: string },
    signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    this.order.push("harness.prompt");
    this.resolveStarted();
    await new Promise<void>((_resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("cancelled", "AbortError"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("cancelled", "AbortError")),
        { once: true },
      );
    });
    yield { kind: "complete", sessionId, requestId: input.requestId, text: "unreachable" };
  }

  override cancel(_requestId: string): Promise<void> {
    this.order.push("harness.cancel");
    return Promise.resolve();
  }
}

describe("ConversationWorkspaceHostProtocol", () => {
  it("binds ephemeral call input to its signed owning device and rejects hijacks and retired-call replays", async () => {
    const now = new Date(), host = await createPairingIdentity("call-host");
    const clients = await Promise.all([createPairingIdentity("caller"), createPairingIdentity("other-controller")]);
    const repository = new InMemoryExecutorStore();
    const service = hostService({ repository, harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const paired = clients.map(client => ({ deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "call-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString() }));
    const controllers = new Map<string, ConversationWorkspaceController>();
    const partials: Array<[string, string]> = [];
    const controlVoiceCall = vi.fn(async (request: import("@assistant/core/conversation").VoiceCallRequest) => ({ active: request.action !== "stop", pending: false, status: "Listening…" }));
    const protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service, controlVoiceCall,
      getPairedDevice: async id => paired.find(device => device.deviceId === id), listPairedDevices: async () => paired,
      send: async envelope => { await controllers.get(envelope.targetDeviceId)!.receive(envelope, host.deviceId); }, now: () => now });
    for (const client of clients) controllers.set(client.deviceId, new ConversationWorkspaceController({ identity: client,
      hostDeviceId: host.deviceId, hostSigningPublicKey: host.publicKey, pairingEpoch: "call-pair", hostEpoch: metadata.hostEpoch,
      ...(client === clients[0] ? { onVoiceCallPartial: (callId: string, text: string) => partials.push([callId, text]) } : {}),
      transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => now }));
    const [caller, other] = clients.map(client => controllers.get(client.deviceId)!);
    const callId = crypto.randomUUID();
    try {
      await replicate(caller, service); await replicate(other, service);
      await caller.controlVoiceCall({ action: "start", callId, conversationId: "assistant-companion", model: "pocket" });
      protocol.voiceCallPartial(callId, "Hello from");
      await vi.waitFor(() => expect(partials).toEqual([[callId, "Hello from"]]));
      protocol.voiceCallPartial("other-call", "Ignore me");
      await new Promise(resolve => setTimeout(resolve));
      expect(partials).toHaveLength(1);
      await protocol.submitVoiceTranscript(callId, "Hello from the phone");
      await service.waitForIdle();
      const history = readThread(service, "assistant-companion");
      // The host transcribed the call, so the host's own signature is on the turn.
      expect(history.messages.find(message => message.role === "user")).toMatchObject({ text: "Hello from the phone", authorDeviceId: host.deviceId });
      paired[0] = { ...paired[0], revokedAt: now.toISOString() } as typeof paired[0];
      await expect(protocol.submitVoiceTranscript(callId, "Speech after revocation")).rejects.toThrow();
      delete (paired[0] as PairedDeviceRecord).revokedAt;
      await caller.controlVoiceCall({ action: "audio", callId, conversationId: "assistant-companion", sequence: 0, pcm: "AAAA" });
      for (const action of ["audio", "stop"] as const) {
        await expect(other.controlVoiceCall(action === "stop" ? { action, callId, conversationId: "assistant-companion" }
          : { action, callId, conversationId: "assistant-companion", sequence: 1, pcm: "AAAA" })).rejects.toThrow();
      }
      expect(controlVoiceCall).toHaveBeenCalledTimes(2);
      await caller.controlVoiceCall({ action: "stop", callId, conversationId: "assistant-companion" });
      await expect(caller.controlVoiceCall({ action: "start", callId, conversationId: "assistant-companion", model: "pocket" })).rejects.toThrow();
      expect(controlVoiceCall).toHaveBeenCalledTimes(3);
      const nextCallId = crypto.randomUUID();
      await other.controlVoiceCall({ action: "start", callId: nextCallId, conversationId: "assistant-companion", model: "omnivoice" });
      protocol.releaseVoiceCall(nextCallId); // Native idle / consent lease expiration.
      await caller.controlVoiceCall({ action: "start", callId: crypto.randomUUID(), conversationId: "assistant-companion", model: "pocket" });
      expect(controlVoiceCall).toHaveBeenCalledTimes(5);
    } finally { controllers.forEach(controller => controller.cancelPendingResultRequests()); await service.dispose(); }
  });

  it("streams a native call's reply as the voice generates it, and sends whole audio only when it cannot", async () => {
    const now = new Date(), host = await createPairingIdentity("stream-host"), client = await createPairingIdentity("stream-caller");
    const service = hostService({ repository: new InMemoryExecutorStore(), harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const paired = [{ deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "call-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString() }];
    const wav = new Uint8Array(44 + 4), view = new DataView(wav.buffer);
    wav.set(new TextEncoder().encode("RIFF....WAVEfmt ")); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 24_000, true); view.setUint16(34, 16, true); wav.set(new TextEncoder().encode("data"), 36); view.setUint32(40, 4, true);
    let finish!: () => void;
    const generating = new Promise<void>(resolve => { finish = resolve; });
    const streamCallSpeech = vi.fn(async (_request: unknown, _text: string, _signal: AbortSignal, onPcm: (pcm: Uint8Array) => Promise<void>) => {
      if (streamCallSpeech.mock.calls.length > 1) return "fallback" as const;
      await onPcm(new Uint8Array(9_600)); await generating; return "streamed" as const;
    });
    const renderMessageSpeech = vi.fn(async () => wav);
    let caller!: ConversationWorkspaceController;
    const protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service, streamCallSpeech, renderMessageSpeech,
      controlVoiceCall: async request => ({ active: request.action !== "stop", pending: false, status: "Listening…" }),
      getPairedDevice: async id => paired.find(device => device.deviceId === id), listPairedDevices: async () => paired,
      send: async envelope => { await caller.receive(envelope, host.deviceId); }, now: () => now });
    caller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId, hostSigningPublicKey: host.publicKey,
      pairingEpoch: "call-pair", hostEpoch: metadata.hostEpoch, transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => now });
    const inbound = new TransformStream<Uint8Array, Uint8Array>(), phone = inbound.writable.getWriter(), frames: number[][] = [];
    const push = async (frame: object) => {
      const body = new TextEncoder().encode(JSON.stringify(frame)), packet = new Uint8Array(4 + body.length);
      new DataView(packet.buffer).setUint32(0, body.length); packet.set(body, 4); await phone.write(packet);
    };
    const callId = crypto.randomUUID(), conversationId = "assistant-companion";
    try {
      await replicate(caller, service);
      await caller.controlVoiceCall({ action: "start", callId, conversationId, model: "pocket", nativeAudio: true });
      const ended = protocol.acceptVoiceStream(client.deviceId, { recv: inbound.readable,
        send: new WritableStream({ write: data => { frames.push([data[4] ?? 0, data.length]); } }) });
      await push({ action: "attach", callId });
      const submit = vi.spyOn(service, "submitLocalTurn").mockResolvedValue({ nodeId: "node", runId: "run" });
      await protocol.submitVoiceTranscript(callId, "Hello");
      expect(submit).toHaveBeenCalledWith(conversationId, "Hello", callId);
      submit.mockRestore();
      await protocol.publishStream({ kind: "text", conversationId, runId: "run", messageId: "reply", text: "First one! Then another! " } as Parameters<typeof protocol.publishStream>[0]);
      // Audible before the voice has finished the phrase.
      await vi.waitFor(() => expect(frames.at(-1)).toEqual([1, 9_605]));
      finish();
      await vi.waitFor(() => expect(frames.at(-1)).toEqual([2, 5]));
      await push({ action: "playback", enabled: true });
      await push({ action: "playback", enabled: false });
      await vi.waitFor(() => expect(frames.slice(-2)).toEqual([[1, 9], [2, 5]]));
      expect(renderMessageSpeech).toHaveBeenCalledTimes(1);
      await push({ action: "stop" });
      await ended;
      // The phone hangs up after its stream has closed, or to a host that has restarted since.
      for (const over of [callId, crypto.randomUUID()])
        await expect(caller.controlVoiceCall({ action: "stop", callId: over, conversationId })).resolves.toMatchObject({ active: false });
    } finally { caller.cancelPendingResultRequests(); await service.dispose(); }
  });

  it("tells a remote caller which call step failed while the native cause stays in host logs", async () => {
    const now = new Date(), host = await createPairingIdentity("call-error-host"), client = await createPairingIdentity("call-error-caller");
    const service = hostService({ repository: new InMemoryExecutorStore(), harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const paired = [{ deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "call-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString() }];
    const native = "speech_models: download size mismatch for C:\\Users\\owner\\AppData\\Roaming\\speech-models\\parakeet.tar.bz2";
    const controlVoiceCall = vi.fn(async () => { throw voiceCallFailureFromNative(native); });
    let caller!: ConversationWorkspaceController;
    const protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service, controlVoiceCall,
      getPairedDevice: async id => paired.find(device => device.deviceId === id), listPairedDevices: async () => paired,
      send: async envelope => { await caller.receive(envelope, host.deviceId); }, now: () => now });
    caller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId, hostSigningPublicKey: host.publicKey,
      pairingEpoch: "call-pair", hostEpoch: metadata.hostEpoch, transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => now });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await replicate(caller, service);
      const failure = await caller.controlVoiceCall({ action: "start", callId: crypto.randomUUID(), conversationId: "assistant-companion", model: "pocket" })
        .then(() => undefined, (error: Error) => error.message);
      expect(failure).toBe(VOICE_CALL_FAILURE_MESSAGES.speech_models);
      expect(warn).toHaveBeenCalledWith("[Assistant][voice-call]", "start", native);
      // A failed start releases the call, so the next attempt reaches the host again.
      await expect(caller.controlVoiceCall({ action: "start", callId: crypto.randomUUID(), conversationId: "assistant-companion", model: "pocket" })).rejects.toThrow();
      expect(controlVoiceCall).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); caller.cancelPendingResultRequests(); await service.dispose(); }
  });

  it("maps tagged native voice errors to their call step and keeps untagged ones as Hermes failures", () => {
    expect(voiceCallFailureFromNative("Error: voice_unavailable: OmniVoice runtime missing").stage).toBe("voice_unavailable");
    expect(voiceCallFailureFromNative("hermes: 502 Bad Gateway").stage).toBe("hermes");
    expect(voiceCallFailureFromNative("Hermes did not confirm voice recording.").stage).toBe("hermes");
    expect(localVoiceError("Error: speech_models: checksum mismatch")).toBe("Error: checksum mismatch");
  });

  it("binds remote maintenance to signed current pairings and acknowledges preparation before restarting", async () => {
    const clock = new Date(), host = await createPairingIdentity("maintenance-host"), client = await createPairingIdentity("maintenance-client");
    const repository = new InMemoryExecutorStore();
    const service = hostService({ repository, harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    let paired: PairedDeviceRecord | undefined = { deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "maintenance-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: clock.toISOString() };
    let controller!: ConversationWorkspaceController;
    const order: string[] = [];
    let rejectRestartNotice = false;
    const maintainHost = vi.fn(async (request: import("@assistant/core/conversation").HostMaintenanceRequest) => ({
      product: "Avatar", currentVersion: "0.2.0", availableVersion: request.action === "prepare_update" ? request.expectedVersion : null,
      operationId: "operationId" in request ? request.operationId : null,
      phase: request.action === "execute" ? "restarting" as const : request.action.startsWith("prepare_") ? "ready" as const : "idle" as const,
      message: "Maintenance status",
    }));
    const finishHostMaintenance = vi.fn(async (_id, _actor, cancel) => { order.push(cancel ? "cancel" : "finalize"); });
    const protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
      getPairedDevice: async id => id === client.deviceId ? paired : undefined, listPairedDevices: async () => paired ? [paired] : [],
      maintainHost, finishHostMaintenance, now: () => clock,
      send: async envelope => {
        if (envelope.payload.kind === "host_maintenance_result") {
          if (envelope.payload.result.phase === "restarting" && rejectRestartNotice) throw new Error("Connection lost");
          await controller.receive(envelope, host.deviceId);
          order.push(envelope.payload.result.phase);
        } else await controller.receive(envelope, host.deviceId);
      },
    });
    controller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey, pairingEpoch: paired.pairingEpoch!, hostEpoch: metadata.hostEpoch,
      transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => clock });
    const operationId = "88888888-8888-4888-8888-888888888888";
    try {
      expect((await controller.requestHostMaintenance({ action: "prepare_update", operationId, issuedAtMs: clock.getTime(), expectedVersion: "0.3.0" })).phase).toBe("ready");
      expect(finishHostMaintenance).not.toHaveBeenCalled();
      await controller.requestHostMaintenance({ action: "execute", operationId });
      await vi.waitFor(() => expect(order).toEqual(["ready", "restarting", "finalize"]));
      expect(maintainHost.mock.calls[0][1]).toEqual(paired);
      const valid = await signConversationWorkspaceEnvelope(client, { targetDeviceId: host.deviceId, pairingEpoch: paired!.pairingEpoch!,
        hostEpoch: metadata.hostEpoch, issuedAt: clock,
        payload: { kind: "request_host_maintenance", requestId: "forged-update", request: { action: "check" } } });
      await expect(protocol.handleEnvelope({ ...valid, targetDeviceId: "another-host" })).rejects.toThrow();
      await expect(protocol.handleEnvelope({ ...valid, hostEpoch: "old-generation" })).rejects.toThrow();
      paired = { ...paired!, revokedAt: clock.toISOString() };
      await expect(controller.requestHostMaintenance({ action: "check" })).rejects.toThrow();
      expect(maintainHost).toHaveBeenCalledTimes(2);
      paired = { ...paired, revokedAt: undefined };
      service.beginAppMaintenance();
      await expect(controller.requestHostMaintenance({ action: "execute", operationId })).rejects.toThrow();
      service.endAppMaintenance();
      expect(controller.getSnapshot().errors).toHaveLength(0); // App maintenance cannot break the chat projection.
      expect(finishHostMaintenance).toHaveBeenCalledTimes(1);
      rejectRestartNotice = true;
      await expect(controller.requestHostMaintenance({ action: "execute", operationId })).rejects.toThrow();
      expect(order.at(-1)).toBe("cancel");
      service.beginAppMaintenance(); // Failed transport releases product admission.
      service.endAppMaintenance();
    } finally { controller.cancelPendingResultRequests(); await service.dispose(); }
  });

  it("warms a paired host and delivers an exact sentence before completion, rejecting forged ranges and cancelled live speech", async () => {
    const now = new Date(), first = "First sentence. ";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    class SentenceHarness extends InstantHarness {
      override async *prompt(sessionId: string, input: { text: string; requestId: string }, signal: AbortSignal): AsyncIterable<HarnessEvent> {
        yield { kind: "reasoning", sessionId, requestId: input.requestId, text: "Never read private reasoning." };
        yield { kind: "message", sessionId, requestId: input.requestId, text: first };
        await Promise.race([gate, new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true }))]);
        yield { kind: "complete", sessionId, requestId: input.requestId, text: first + "Final tail." };
      }
    }
    const host = await createPairingIdentity("stream-speech-host"), client = await createPairingIdentity("stream-speech-client");
    const repository = new InMemoryExecutorStore();
    const service = hostService({ repository, harness: new SentenceHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const paired: PairedDeviceRecord = { deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "live-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString() };
    const bytes = speechWave(), render = vi.fn(async () => bytes), warm = vi.fn(async () => undefined);
    const voice = vi.fn(async () => ({ installed: false, installing: true, state: "running", stage: "model",
      message: "Downloading voice model", voiceName: "Kasane Teto" }));
    let receiver!: MessageSpeechReceiver, controller!: ConversationWorkspaceController;
    const delivered = vi.fn(async (_target, binding, data) => {
      const sink = await receiver.createSink(binding, host.deviceId);
      await sink.write(data); await sink.close();
    });
    const protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
      getPairedDevice: async () => paired, listPairedDevices: async () => [paired],
      send: envelope => controller.receive(envelope, host.deviceId),
      prepareMessageSpeech: warm, ensureMessageSpeechVoice: voice, renderMessageSpeech: render, sendMessageSpeech: delivered, now: () => now });
    controller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey, pairingEpoch: paired.pairingEpoch!, hostEpoch: metadata.hostEpoch,
      transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => now });
    try {
      await loggedPrompt(service, { commandId: "live-prompt", subjectDigest: "b".repeat(64), conversationId: "live-speech",
        senderDeviceId: client.deviceId, userMessageId: "live-user", assistantMessageId: "live-reply", runId: "live-run",
        text: "Please answer.", harnessKind: "hermes", createdAtMs: now.getTime() });
      await vi.waitFor(async () => expect((await service.savedReply("live-speech", "live-reply"))?.text).toBe(first));
      await replicate(controller, service);
      await controller.prepareMessageSpeech("live-speech", "pocket");
      expect(warm).toHaveBeenCalledExactlyOnceWith("pocket");
      // A paired client can start the host's voice download and read its progress.
      await expect(controller.ensureMessageSpeechVoice("live-speech", "pocket", true))
        .resolves.toMatchObject({ installed: false, installing: true, message: "Downloading voice model" });
      expect(voice).toHaveBeenCalledExactlyOnceWith("pocket", true);
      // The reply is still being written: it is not in the log yet.
      expect(controller.getSnapshot().projections["live-speech"].messages.map(value => value.messageId)).toEqual(["live-user"]);
      const range = { start: 0, end: first.length - 1 };
      const context: MessageSpeechContext = { accountId: "account", hostDeviceId: host.deviceId, hostEpoch: metadata.hostEpoch,
        request: { conversationId: "live-speech", messageId: "live-reply", 
          model: "pocket", speed: 1, range, textDigest: await speechDigest(new TextEncoder().encode(first.slice(0, range.end))) } };
      receiver = new MessageSpeechReceiver(async () => context, request => controller.requestMessageSpeech(request), request => controller.cancelMessageSpeech(request));
      expect(await receiver.load("live-reply", "pocket", 1, new AbortController().signal, range)).toEqual(bytes);
      expect(render).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ range }), "First sentence.", expect.any(AbortSignal));
      expect(readThread(service, "live-speech").messages.some(value => value.messageId === "live-reply")).toBe(false);
      await expect(controller.requestMessageSpeech({ ...context.request, requestId: crypto.randomUUID(), range: { start: 1, end: range.end } })).rejects.toThrow("not found");
      expect(render).toHaveBeenCalledTimes(1);
      render.mockImplementationOnce(async () => {
        await service.cancelRun({ commandId: "cancel-live", subjectDigest: "c".repeat(64), conversationId: "live-speech",
          senderDeviceId: client.deviceId, runId: "live-run", cancelledAtMs: now.getTime() });
        await service.abortRunAfterCancellationAck("live-speech", "live-run");
        await service.waitForIdle(); return bytes;
      });
      await expect(receiver.load("live-reply", "pocket", 1, new AbortController().signal, range)).rejects.toThrow("not found");
      expect(delivered).toHaveBeenCalledTimes(1);
    } finally { release(); receiver?.close(); controller.cancelPendingResultRequests(); await service.dispose(); }
  });

  it("delivers canonical speech through signed host/client requests and rejects unauthorized or cancelled generation", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("speech-host"), client = await createPairingIdentity("speech-client");
    const repository = new InMemoryExecutorStore();
    const service = hostService({ repository, harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const spoken = "Here is the verified finding.";
    await turnLog(service).execution.recordCompletion!("speech-chat", "speech-reply", spoken, []);
    let paired: PairedDeviceRecord = { deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "speech-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString() };
    const bytes = speechWave(), textDigest = await speechDigest(new TextEncoder().encode(spoken));
    const context: MessageSpeechContext = { accountId: "account", hostDeviceId: host.deviceId, hostEpoch: metadata.hostEpoch,
      request: { conversationId: "speech-chat", messageId: "speech-reply", 
        textDigest, model: "pocket", speed: 1 } };
    const sent: ConversationWorkspaceEnvelope[] = [];
    let receiver!: MessageSpeechReceiver, protocol!: ConversationWorkspaceHostProtocol, controller!: ConversationWorkspaceController;
    const render = vi.fn(async () => bytes);
    const deliver = vi.fn(async (target, binding, data) => {
      expect(target).toBe(client.deviceId);
      const sink = await receiver.createSink(binding, host.deviceId);
      await sink.write(data); await sink.close(); expect(await sink.verifySha256!(binding.audio.assetId)).toBe(true);
    });
    protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
      getPairedDevice: async () => paired, listPairedDevices: async () => [paired],
      send: async envelope => { sent.push(envelope); await controller.receive(envelope, host.deviceId); },
      renderMessageSpeech: render, sendMessageSpeech: deliver, now: () => now });
    controller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey, pairingEpoch: paired.pairingEpoch!, hostEpoch: metadata.hostEpoch,
      transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => now });
    await replicate(controller, service);
    receiver = new MessageSpeechReceiver(async () => context,
      request => controller.requestMessageSpeech(request), request => controller.cancelMessageSpeech(request));
    expect(await receiver.load("speech-reply", "pocket", 1, new AbortController().signal)).toEqual(bytes);
    expect(render).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ textDigest }), spoken, expect.any(AbortSignal));
    expect(sent.at(-1)!.payload.kind).toBe("message_speech_sent");
    // A fabricated message digest cannot turn this into an arbitrary speech endpoint.
    await expect(controller.requestMessageSpeech({ ...context.request, requestId: crypto.randomUUID(), textDigest: "f".repeat(64) })).rejects.toThrow("not found");
    expect(render).toHaveBeenCalledTimes(1);

    let finish!: (value: Uint8Array<ArrayBuffer>) => void, rendering!: () => void;
    const started = new Promise<void>(resolve => { rendering = resolve; });
    render.mockImplementationOnce(async () => { rendering(); return new Promise(resolve => { finish = resolve; }); });
    const stop = new AbortController(), work = receiver.load("speech-reply", "pocket", 1, stop.signal);
    const rejection = expect(work).rejects.toThrow("cancelled");
    await started; stop.abort(); await rejection;
    await vi.waitFor(() => expect(render.mock.calls.at(-1)![2].aborted).toBe(true));
    const sentBeforeFinish = sent.length;
    finish(bytes);
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(sentBeforeFinish));
    expect(deliver).toHaveBeenCalledTimes(1);

    // Expose the failed speech stage without forwarding provider/transport secrets.
    for (const [failure, expected] of [
      ["private-provider-token", "host could not generate speech"],
      ["Host voice is busy. Try again when speech finishes.", "preparing another voice reply"],
      ["Set up this voice on your host first.", "Set up the selected voice"],
    ]) {
      now.setTime(now.getTime() + 60_000);
      render.mockRejectedValueOnce(new Error(failure));
      await expect(receiver.load("speech-reply", "pocket", 1, new AbortController().signal)).rejects.toThrow(expected);
      expect(JSON.stringify(sent.at(-1)?.payload)).not.toContain("private-provider-token");
    }
    now.setTime(now.getTime() + 60_000);
    deliver.mockRejectedValueOnce(new Error("private-transport-token"));
    await expect(receiver.load("speech-reply", "pocket", 1, new AbortController().signal)).rejects.toThrow("could not be delivered");
    expect(JSON.stringify(sent.at(-1)?.payload)).not.toContain("private-transport-token");

    render.mockImplementationOnce(async () => { paired = { ...paired, revokedAt: now.toISOString() }; return bytes; });
    await expect(receiver.load("speech-reply", "pocket", 1, new AbortController().signal)).rejects.toThrow();
    expect(deliver).toHaveBeenCalledTimes(2);
    receiver.close(); controller.cancelPendingResultRequests();
  });

  it("streams an in-call Pocket clause, falls back to one WAV, and hang-up does not send both", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("call-speech-host"), client = await createPairingIdentity("call-speech-client");
    const service = hostService({ repository: new InMemoryExecutorStore(), harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const spoken = "Here is the verified finding.";
    await turnLog(service).execution.recordCompletion!("speech-chat", "speech-reply", spoken, []);
    const paired: PairedDeviceRecord = { deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "speech-pair",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString() };
    const bytes = speechWave(), textDigest = await speechDigest(new TextEncoder().encode(spoken));
    const callId = crypto.randomUUID();
    const context: MessageSpeechContext = { accountId: "account", hostDeviceId: host.deviceId, hostEpoch: metadata.hostEpoch,
      request: { conversationId: "speech-chat", messageId: "speech-reply", textDigest, model: "pocket", speed: 1 } };
    const heard: number[] = [];
    let mode: "stream" | "fallback" | "wait" = "stream";
    const render = vi.fn(async () => bytes);
    const frames: string[] = [];
    let receiver!: MessageSpeechReceiver, protocol!: ConversationWorkspaceHostProtocol, controller!: ConversationWorkspaceController;
    const deliver = vi.fn(async (_target: string, binding: { audio: { assetId: string } }, data: Uint8Array) => {
      const sink = await receiver.createSink(binding as never, host.deviceId);
      await sink.write(data); await sink.close();
    });
    protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host, service, accountId: "account",
      getPairedDevice: async () => paired, listPairedDevices: async () => [paired],
      send: async envelope => { await controller.receive(envelope, host.deviceId); },
      controlVoiceCall: async request => ({ active: request.action !== "stop", pending: false, status: "Listening" }),
      renderMessageSpeech: render, sendMessageSpeech: deliver,
      streamCallSpeech: async (_request, _text, signal, onPcm) => {
        if (mode === "wait") {
          await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Speech request cancelled.", "AbortError")), { once: true }));
        }
        if (mode === "fallback") return "fallback";
        await onPcm(Uint8Array.of(1, 0, 2, 0));
        return "streamed";
      },
      sendCallSpeech: async (_target, frame) => {
        frames.push(frame.type);
        await receiver.acceptCallFrame(frame, host.deviceId);
      },
      now: () => now,
    });
    controller = new ConversationWorkspaceController({ identity: client, hostDeviceId: host.deviceId,
      hostSigningPublicKey: host.publicKey, pairingEpoch: paired.pairingEpoch!, hostEpoch: metadata.hostEpoch,
      transport: { send: envelope => protocol.handleEnvelope(envelope) }, now: () => now });
    await replicate(controller, service);
    receiver = new MessageSpeechReceiver(async () => context,
      request => controller.requestMessageSpeech(request), request => controller.cancelMessageSpeech(request));
    await controller.controlVoiceCall({ action: "start", callId, conversationId: "speech-chat", model: "pocket" });
    await expect(receiver.stream("speech-reply", "pocket", 1, new AbortController().signal, undefined, callId, pcm => {
      heard.push(new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength).getInt16(0, true));
    })).resolves.toBe("pcm");
    expect(frames).toEqual(["start", "pcm", "end"]);
    expect(heard).toEqual([1]);
    expect(render).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();

    mode = "fallback";
    frames.length = 0;
    await expect(receiver.stream("speech-reply", "pocket", 1, new AbortController().signal, undefined, callId, () => undefined)).resolves.toEqual(bytes);
    expect(frames).toEqual([]);
    expect(render).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();

    mode = "wait";
    const waiting = receiver.stream("speech-reply", "pocket", 1, new AbortController().signal, undefined, callId, () => undefined);
    const rejection = expect(waiting).rejects.toThrow();
    await controller.controlVoiceCall({ action: "stop", callId, conversationId: "speech-chat" });
    await rejection;
    expect(render).toHaveBeenCalledOnce();
    receiver.close(); controller.cancelPendingResultRequests();
  });
  it.each(["allow_once", "deny_once"] as const)(
    "redelivers a signed %s decision with its original receipt across clock changes", async (choice) => {
    let clock = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("approval-host"), client = await createPairingIdentity("approval-client");
    const repository = new InMemoryExecutorStore(), harness = new InstantHarness();
    const respond = vi.spyOn(harness, "respondToPermission").mockRejectedValueOnce(new Error("Known undelivered fixture"));
    const service = hostService({ repository, harness, hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    try {
      await admittedTurn(turnLog(service), repository, {commandId:"prompt",subjectDigest:"b".repeat(64),conversationId:"approval-chat",senderDeviceId:client.deviceId,
        userMessageId:"user",assistantMessageId:"assistant",runId:"run",text:"Authorized fixture",harnessKind:"hermes",createdAtMs:clock.getTime()});
      await repository.startRun({conversationId:"approval-chat",runId:"run",adapterId:harness.metadata.id,harnessSessionId:"session",startedAtMs:clock.getTime()});
      await askedApproval(service,{permissionRequestId:"permission",conversationId:"approval-chat",runId:"run",
        approvalSubjectDigest:"c".repeat(64),title:"Computer control",description:"Allow one fixture step?"});
      const paired: PairedDeviceRecord = {deviceId:client.deviceId,hostDeviceId:host.deviceId,pairingEpoch:"pairing",
        signingPublicKey:JSON.stringify(client.publicKey),pairedAt:clock.toISOString()};
      const sent: ConversationWorkspaceEnvelope[] = [];
      const protocol = new ConversationWorkspaceHostProtocol({hostIdentity:host,service,getPairedDevice:async()=>paired,
        listPairedDevices:async()=>[paired],send:async envelope=>{sent.push(envelope);},now:()=>clock});
      const envelope = await signConversationWorkspaceEnvelope(client,{targetDeviceId:host.deviceId,pairingEpoch:paired.pairingEpoch!,
        hostEpoch:metadata.hostEpoch,issuedAt:clock,payload:{kind:"decide_approval",commandId:"decision",conversationId:"approval-chat",runId:"run",
          permissionRequestId:"permission",approvalSubjectDigest:"c".repeat(64),decision:choice}});
      const decision = vi.spyOn(service,"decideApproval");
      await protocol.handleEnvelope(envelope);
      expect(respond).toHaveBeenCalledTimes(1);
      const original = await service.savedApprovalDecision("approval-chat","permission");
      expect(original).toBeDefined();
      clock = new Date(clock.getTime()+2_000);
      await protocol.handleEnvelope(envelope);
      expect(sent.at(-1)?.payload).toMatchObject({kind:"mutation_ack",commandId:"decision",action:"approval.applied"});
      expect(decision.mock.calls.at(-1)?.[0]).toEqual(original);
      expect(respond).toHaveBeenCalledTimes(2);
      clock = new Date(clock.getTime()+2_000);
      await protocol.handleEnvelope(envelope);
      expect(sent.at(-1)?.payload).toMatchObject({kind:"mutation_ack",commandId:"decision",action:"approval.applied"});
      expect(respond).toHaveBeenCalledTimes(2);
    } finally { await service.dispose(); }
  });

  it("streams a screen only to a subscribed, currently paired conversation member", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-screen");
    const client = await createPairingIdentity("mobile-screen");
    const repository = new InMemoryExecutorStore();
    const service = hostService({ repository, harness: new InstantHarness(), hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    let paired: PairedDeviceRecord = {
      deviceId: client.deviceId, hostDeviceId: host.deviceId, pairingEpoch: "screen-pairing",
      signingPublicKey: JSON.stringify(client.publicKey), pairedAt: now.toISOString(),
    };
    const sendAgentScreenFrame = vi.fn().mockResolvedValue(undefined);
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host, service,
      getPairedDevice: async () => paired,
      listPairedDevices: async () => [paired],
      send: async () => undefined,
      sendAgentScreenFrame,
      now: () => now,
    });
    const frame = {
      conversationId: "screen-chat", runId: "run-1", captureId: "capture-1",
      dataUrl: "data:image/png;base64,aGVsbG8=",
    };
    await protocol.publishAgentScreenFrame(frame);
    expect(sendAgentScreenFrame).not.toHaveBeenCalled();
    await protocol.handleEnvelope(await signConversationWorkspaceEnvelope(client, {
      targetDeviceId: host.deviceId, pairingEpoch: paired.pairingEpoch!,
      hostEpoch: metadata.hostEpoch, issuedAt: now,
      payload: { kind: "subscribe_conversation", requestId: "screen-subscribe", conversationId: "screen-chat"},
    }));
    await protocol.publishAgentScreenFrame(frame);
    expect(sendAgentScreenFrame).toHaveBeenCalledExactlyOnceWith(client.deviceId, frame);
    paired = { ...paired, revokedAt: now.toISOString() };
    await protocol.publishAgentScreenFrame(frame);
    expect(sendAgentScreenFrame).toHaveBeenCalledTimes(1);
  });

  it("rejects stale pairing epochs and does not apply the mutation", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-1");
    const client = await createPairingIdentity("mobile-1");
    const repository = new InMemoryExecutorStore();
    const service = hostService({
      repository,
      harness: new InstantHarness(),
      hostDeviceId: host.deviceId,
    });
    const metadata = await service.initialize();
    const paired: PairedDeviceRecord = {
      deviceId: client.deviceId,
      hostDeviceId: host.deviceId,
      pairingEpoch: "current-pairing",
      signingPublicKey: JSON.stringify(client.publicKey),
      pairedAt: now.toISOString(),
    };
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async () => paired,
      listPairedDevices: async () => [paired],
      send: async () => undefined,
      now: () => now,
    });
    const request = await signConversationWorkspaceEnvelope(client, {
      targetDeviceId: host.deviceId,
      pairingEpoch: "stale-pairing",
      hostEpoch: metadata.hostEpoch,
      issuedAt: now,
      payload: {
        kind: "cancel_run",
        commandId: "cancel-1",
        conversationId: "conversation-1",
        runId: "run-1",
        reason: null,
      },
    });

    const cancel = vi.spyOn(service, "cancelRun");
    await expect(protocol.handleEnvelope(request)).rejects.toThrow("pairing epoch");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("maps typed repository failures to fixed safe protocol errors", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-errors");
    const client = await createPairingIdentity("mobile-errors");
    const repository = new InMemoryExecutorStore();
    const service = hostService({
      repository,
      harness: new InstantHarness(),
      hostDeviceId: host.deviceId,
    });
    const metadata = await service.initialize();
    const paired: PairedDeviceRecord = {
      deviceId: client.deviceId,
      hostDeviceId: host.deviceId,
      pairingEpoch: "pairing-errors",
      signingPublicKey: JSON.stringify(client.publicKey),
      pairedAt: now.toISOString(),
    };
    const sent: ConversationWorkspaceEnvelope[] = [];
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async () => paired,
      listPairedDevices: async () => [paired],
      send: async (envelope) => {
        sent.push(envelope);
      },
      now: () => now,
    });
    const sendRequest = async (
      payload: Parameters<typeof signConversationWorkspaceEnvelope>[1]["payload"],
    ) => {
      await protocol.handleEnvelope(await signConversationWorkspaceEnvelope(client, {
        targetDeviceId: host.deviceId,
        pairingEpoch: paired.pairingEpoch!,
        hostEpoch: metadata.hostEpoch,
        issuedAt: now,
        payload,
      }));
      const response = await verifyConversationWorkspaceEnvelope(sent.at(-1)!, host.publicKey, {
        expectedSenderDeviceId: host.deviceId,
        expectedTargetDeviceId: client.deviceId,
        expectedPairingEpoch: paired.pairingEpoch,
        expectedHostEpoch: metadata.hostEpoch,
        now,
      });
      if (response.payload.kind !== "workspace_error") {
        throw new Error(`Expected workspace_error, received ${response.payload.kind}.`);
      }
      return response.payload;
    };

    vi.spyOn(repository, "cancelRun").mockRejectedValueOnce(new ConversationWorkspaceRepositoryError("conflict", "revision"));
    const conflict = await sendRequest({
      kind: "cancel_run",
      commandId: "cancel-conflict",
      conversationId: "conversation-errors",
      runId: "some-run",
      reason: null,
    });
    expect(conflict).toMatchObject({
      code: "conflict",
      message: "The conversation changed before this request could be applied.",
    });

    const notFound = await sendRequest({
      kind: "cancel_run",
      commandId: "cancel-missing",
      conversationId: "conversation-errors",
      runId: "missing-run",
      reason: null,
    });
    expect(notFound).toMatchObject({
      code: "not_found",
      message: "The requested conversation resource was not found.",
    });

    vi.spyOn(repository, "cancelRun").mockRejectedValueOnce(
      new ConversationWorkspaceRepositoryError(
        "storage_full",
        "SQLITE_FULL /Users/private/assistant.sqlite3 token=secret",
      ),
    );
    const storageFull = await sendRequest({
      kind: "cancel_run",
      commandId: "cancel-storage-full",
      conversationId: "conversation-errors",
      runId: "some-run",
      reason: null,
    });
    expect(storageFull).toMatchObject({
      code: "storage_full",
      message: "The host does not have enough storage to complete this request.",
    });
    expect(JSON.stringify(storageFull)).not.toContain("SQLITE_FULL");
    expect(JSON.stringify(storageFull)).not.toContain("/Users/private");
    expect(JSON.stringify(storageFull)).not.toContain("secret");
  });

  it("fails closed without replying when the sender pairing is revoked", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-revoked");
    const client = await createPairingIdentity("mobile-revoked");
    const repository = new InMemoryExecutorStore();
    const service = hostService({
      repository,
      harness: new InstantHarness(),
      hostDeviceId: host.deviceId,
    });
    const metadata = await service.initialize();
    const revoked: PairedDeviceRecord = {
      deviceId: client.deviceId,
      hostDeviceId: host.deviceId,
      pairingEpoch: "pairing-revoked",
      signingPublicKey: JSON.stringify(client.publicKey),
      pairedAt: now.toISOString(),
      revokedAt: now.toISOString(),
    };
    const send = vi.fn();
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async () => revoked,
      listPairedDevices: async () => [],
      send,
      now: () => now,
    });
    const request = await signConversationWorkspaceEnvelope(client, {
      targetDeviceId: host.deviceId,
      pairingEpoch: revoked.pairingEpoch!,
      hostEpoch: metadata.hostEpoch,
      issuedAt: now,
      payload: { kind: "subscribe_conversation", requestId: "revoked-subscribe", conversationId: "assistant-companion" },
    });

    await expect(protocol.handleEnvelope(request)).rejects.toThrow("current pairing");
    expect(send).not.toHaveBeenCalled();
  });

  it("rate-limits before service or harness work and refills", async () => {
    let nowMs = Date.parse("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-rate");
    const client = await createPairingIdentity("mobile-rate");
    const harness = new InstantHarness();
    const service = hostService({ repository: new InMemoryExecutorStore(), harness, hostDeviceId: host.deviceId });
    const metadata = await service.initialize();
    const paired: PairedDeviceRecord = {
      deviceId: client.deviceId,
      hostDeviceId: host.deviceId,
      pairingEpoch: "pairing-rate",
      signingPublicKey: JSON.stringify(client.publicKey),
      pairedAt: new Date(nowMs).toISOString(),
    };
    const memory = vi.spyOn(service, "controlMemory").mockRejectedValue(new Error("No memory here"));
    const sent: ConversationWorkspaceEnvelope[] = [];
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async () => paired,
      listPairedDevices: async () => [paired],
      send: async (envelope) => { sent.push(envelope); },
      now: () => new Date(nowMs),
      requestRateLimiter: new ConversationRequestRateLimiter({
        nowMs: () => nowMs,
        policies: { synchronization: { capacity: 1, refillTokensPerSecond: 1 } },
      }),
    });
    const send = async (requestId: string) => {
      await protocol.handleEnvelope(await signConversationWorkspaceEnvelope(client, {
        targetDeviceId: host.deviceId,
        pairingEpoch: paired.pairingEpoch!,
        hostEpoch: metadata.hostEpoch,
        issuedAt: new Date(nowMs),
        payload: { kind: "request_memory", requestId, conversationId: "assistant-companion", request: { kind: "status" } },
      }));
      return sent.at(-1)!.payload;
    };

    await send("memory-rate-1");
    expect(memory).toHaveBeenCalledTimes(1);
    expect(await send("memory-rate-2")).toMatchObject({
      kind: "workspace_error",
      requestId: "memory-rate-2",
      code: "rate_limited",
      message: "Conversation requests are temporarily limited. Please try again.",
      retryable: true,
    });
    expect(memory).toHaveBeenCalledTimes(1);

    nowMs += 1_000;
    await send("memory-rate-3");
    expect(memory).toHaveBeenCalledTimes(2);
  });

  it("ACKs the durable cancellation commit before aborting Hermes and replays it exactly", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("desktop-1");
    const client = await createPairingIdentity("mobile-1");
    const repository = new InMemoryExecutorStore();
    const harness = new BlockingHarness();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: host.deviceId,
    });
    const metadata = await service.initialize();
    await loggedPrompt(service, {
      commandId: "prompt-cancel",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-cancel",
      senderDeviceId: client.deviceId,
      userMessageId: "user-cancel",
      assistantMessageId: "assistant-cancel",
      runId: "run-cancel",
      text: "Keep running",
      harnessKind: "hermes",
      createdAtMs: now.getTime() - 1_000,
    });
    await harness.started;

    const paired: PairedDeviceRecord = {
      deviceId: client.deviceId,
      hostDeviceId: host.deviceId,
      pairingEpoch: "pairing-cancel",
      signingPublicKey: JSON.stringify(client.publicKey),
      pairedAt: now.toISOString(),
    };
    const sent: ConversationWorkspaceEnvelope[] = [];
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async () => paired,
      listPairedDevices: async () => [paired],
      send: async (envelope) => {
        if (sent.length === 0) {
          const run = (await repository.listRecoverableRuns())
            .find((candidate) => candidate.runId === "run-cancel");
          expect(run?.state).toBe("cancelling");
        }
        harness.order.push("transport.ack");
        sent.push(envelope);
      },
      now: () => now,
    });
    const request = await signConversationWorkspaceEnvelope(client, {
      targetDeviceId: host.deviceId,
      pairingEpoch: paired.pairingEpoch!,
      hostEpoch: metadata.hostEpoch,
      issuedAt: now,
      payload: {
        kind: "cancel_run",
        commandId: "cancel-1",
        conversationId: "conversation-cancel",
        runId: "run-cancel",
        reason: "Stop now",
      },
    });

    await protocol.handleEnvelope(request);
    await service.waitForIdle();
    expect(harness.order.indexOf("transport.ack"))
      .toBeLessThan(harness.order.indexOf("harness.cancel"));
    const first = await verifyConversationWorkspaceEnvelope(sent[0]!, host.publicKey, {
      expectedSenderDeviceId: host.deviceId,
      expectedTargetDeviceId: client.deviceId,
      expectedPairingEpoch: paired.pairingEpoch,
      expectedHostEpoch: metadata.hostEpoch,
      now,
    });
    expect(first.payload).toMatchObject({
      kind: "mutation_ack",
      commandId: "cancel-1",
      action: "run.cancelled",
      subjectDigest: request.payloadDigest,
    });
    const history = readThread(service, "conversation-cancel");
    expect(history.messages.at(-1)).toMatchObject({
      status: "cancelled",
      finishReason: "cancelled",
    });

    await protocol.handleEnvelope(request);
    const second = await verifyConversationWorkspaceEnvelope(sent[1]!, host.publicKey, {
      expectedSenderDeviceId: host.deviceId,
      expectedTargetDeviceId: client.deviceId,
      expectedPairingEpoch: paired.pairingEpoch,
      expectedHostEpoch: metadata.hostEpoch,
      now,
    });
    expect(second.payload).toMatchObject({
      kind: "mutation_ack",
      commandId: "cancel-1",
      action: "run.cancelled",
      subjectDigest: request.payloadDigest,
    });
    expect(harness.order.filter((entry) => entry === "harness.cancel")).toHaveLength(1);
  });

  it("streams partial replies to settled desktop peers subscribed to the active conversation", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const workspaceId = "aw-shared-desktop-stream";
    const windows = await createPairingIdentity("desktop-windows");
    const macbook = await createPairingIdentity("desktop-macbook");
    const windowsService = hostService({
      repository: new InMemoryExecutorStore(),
      harness: new InstantHarness(),
      hostDeviceId: windows.deviceId,
    });
    const macbookService = hostService({
      repository: new InMemoryExecutorStore(),
      harness: new InstantHarness(),
      hostDeviceId: macbook.deviceId,
    });
    await windowsService.initialize();
    await macbookService.initialize();

    const makeReplicaStore = () => ({
      accountWorkspaceId: workspaceId,
      readFrontier: async () => [],
      exportMissing: async () => [],
      ingestBatch: async () => ({ outcome: "noop" as const, applied: 0 }),
    });

    const receivedOnMacbook: ConversationWorkspaceEnvelope["payload"][] = [];
    let windowsProtocol!: ConversationWorkspaceHostProtocol;
    let macbookProtocol!: ConversationWorkspaceHostProtocol;

    const peerForMacbook = { deviceId: macbook.deviceId, signingPublicKey: macbook.publicKey, pairingEpoch: "pair-1" };
    const peerForWindows = { deviceId: windows.deviceId, signingPublicKey: windows.publicKey, pairingEpoch: "pair-1" };

    windowsProtocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: windows,
      service: windowsService,
      getPairedDevice: async () => undefined,
      listPairedDevices: async () => [],
      send: async (envelope) => { await macbookProtocol.handleEnvelope(envelope); },
      replication: {
        store: makeReplicaStore(),
        settledPeer: (id) => (id === macbook.deviceId ? peerForMacbook : undefined),
        settledDeviceIds: () => [macbook.deviceId],
        send: async (envelope) => { await macbookProtocol.handleEnvelope(envelope); },
      },
      now: () => now,
    });

    macbookProtocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: macbook,
      service: macbookService,
      getPairedDevice: async () => undefined,
      listPairedDevices: async () => [],
      send: async (envelope) => { await windowsProtocol.handleEnvelope(envelope); },
      replication: {
        store: makeReplicaStore(),
        settledPeer: (id) => (id === windows.deviceId ? peerForWindows : undefined),
        settledDeviceIds: () => [windows.deviceId],
        send: async (envelope) => { await windowsProtocol.handleEnvelope(envelope); },
      },
      onPeerStreamDelta: (delta) => { receivedOnMacbook.push(delta); },
      now: () => now,
    });

    await macbookProtocol.setActivePeerConversation("assistant-companion");
    await macbookProtocol.replicaPeerReady(windows.deviceId);

    await windowsProtocol.publishStream({
      conversationId: "assistant-companion",
      runId: "run-1",
      messageId: "assistant-msg-1",
      streamSequence: 1,
      kind: "text",
      text: "Sure — I'll hand that off to a research specialist.",
    });

    expect(trace.invoke.mock.calls).toHaveLength(1);
    expect(trace.invoke.mock.calls[0]).toEqual(["assistant_desktop_dispatch_trace", {
      stage: "stream.publish",
      detail: expect.stringMatching(/^conv=assistant-companion seq=1 chars=51 at=\d+$/),
    }]);
    expect(receivedOnMacbook).toHaveLength(1);
    expect(receivedOnMacbook[0]).toMatchObject({
      kind: "stream_delta",
      conversationId: "assistant-companion",
      runId: "run-1",
      messageId: "assistant-msg-1",
      deltaKind: "text",
      text: "Sure — I'll hand that off to a research specialist.",
    });

    await macbookProtocol.setActivePeerConversation("other-conversation");
    await windowsProtocol.publishStream({
      conversationId: "assistant-companion",
      runId: "run-1",
      messageId: "assistant-msg-1",
      streamSequence: 2,
      kind: "text",
      text: "Should not arrive after unsubscribe.",
    });
    expect(receivedOnMacbook).toHaveLength(1);
  });

  it("sends conversation subscriptions to desktop peers only, never to a phone or browser", async () => {
    const windows = await createPairingIdentity("desktop-windows");
    const phone = await createPairingIdentity("mobile-phone");
    const browser = await createPairingIdentity("browser-controller");
    const macbook = await createPairingIdentity("desktop-macbook");
    const service = hostService({
      repository: new InMemoryExecutorStore(),
      harness: new InstantHarness(),
      hostDeviceId: windows.deviceId,
    });
    await service.initialize();
    const peers = new Map([phone, browser, macbook].map((device) => [device.deviceId, {
      deviceId: device.deviceId, signingPublicKey: device.publicKey, pairingEpoch: "pair-1",
    }]));
    const sent: ConversationWorkspaceEnvelope[] = [];
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: windows,
      service,
      getPairedDevice: async () => undefined,
      listPairedDevices: async () => [],
      send: async (envelope) => { sent.push(envelope); },
      replication: {
        store: {
          accountWorkspaceId: "aw-phone-subscriptions",
          readFrontier: async () => [],
          exportMissing: async () => [],
          ingestBatch: async () => ({ outcome: "noop" as const, applied: 0 }),
        },
        settledPeer: (id) => peers.get(id),
        settledDeviceIds: () => [...peers.keys()],
        // Mirrors desktopHistoryReplication: controllers never get peer streams.
        streamsConversations: (id) => id === macbook.deviceId,
        send: async (envelope) => { sent.push(envelope); },
      },
      now: () => new Date("2026-07-26T12:00:00.000Z"),
    });

    await protocol.setActivePeerConversation("assistant-companion");
    await protocol.replicaPeerReady(phone.deviceId);
    await protocol.replicaPeerReady(browser.deviceId);
    await protocol.replicaPeerReady(macbook.deviceId);

    const subscriptions = sent.filter((envelope) => envelope.payload.kind === "subscribe_conversation");
    expect(subscriptions.map((envelope) => envelope.targetDeviceId)).toEqual([macbook.deviceId, macbook.deviceId]);
  });

  it("re-subscribes on host replica_heads reconnect and keeps both main and worker streams subscribed", async () => {
    const now = new Date("2026-12-05T20:30:00.000Z");
    const windows = await createPairingIdentity("windows-host");
    const macbook = await createPairingIdentity("macbook-peer");
    const pairingEpoch = "epoch-reconnect-stream";
    const workspaceId = "aw-reconnect-stream";

    const makeReplicaStore = () => ({
      accountWorkspaceId: workspaceId,
      readFrontier: async () => [],
      exportMissing: async () => ({ entries: [], complete: true }),
      ingestBatch: async () => ({ outcome: "applied" as const, head: null }),
    });
    const peerForMacbook = { deviceId: macbook.deviceId, signingPublicKey: macbook.publicKey, pairingEpoch };
    const peerForWindows = { deviceId: windows.deviceId, signingPublicKey: windows.publicKey, pairingEpoch };
    const windowsService = { listConversations: async () => [], getConversation: async () => null } as unknown as ConversationHostService;
    const macbookService = { listConversations: async () => [], getConversation: async () => null } as unknown as ConversationHostService;

    const receivedOnMacbook: Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>[] = [];
    let windowsProtocol!: ConversationWorkspaceHostProtocol;
    let macbookProtocol!: ConversationWorkspaceHostProtocol;

    const makeWindowsProtocol = () => new ConversationWorkspaceHostProtocol({
      hostIdentity: windows,
      service: windowsService,
      getPairedDevice: async () => undefined,
      listPairedDevices: async () => [],
      send: async (envelope) => { await macbookProtocol.handleEnvelope(envelope); },
      replication: {
        store: makeReplicaStore(),
        settledPeer: (id) => (id === macbook.deviceId ? peerForMacbook : undefined),
        settledDeviceIds: () => [macbook.deviceId],
        send: async (envelope) => { await macbookProtocol.handleEnvelope(envelope); },
      },
      now: () => now,
    });

    windowsProtocol = makeWindowsProtocol();
    macbookProtocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: macbook,
      service: macbookService,
      getPairedDevice: async () => undefined,
      listPairedDevices: async () => [],
      send: async (envelope) => { await windowsProtocol.handleEnvelope(envelope); },
      replication: {
        store: makeReplicaStore(),
        settledPeer: (id) => (id === windows.deviceId ? peerForWindows : undefined),
        settledDeviceIds: () => [windows.deviceId],
        send: async (envelope) => { await windowsProtocol.handleEnvelope(envelope); },
      },
      onPeerStreamDelta: (delta) => { receivedOnMacbook.push(delta); },
      now: () => now,
    });

    // Open both main chat and a side worker thread.
    await macbookProtocol.setActivePeerConversation("assistant-companion", "assistant-companion:task:w1");
    await macbookProtocol.replicaPeerReady(windows.deviceId);

    // Simulate host restart (fresh protocol with empty in-memory peerSubscriptions)
    // followed by the host's reconnect replica_heads handshake.
    windowsProtocol = makeWindowsProtocol();
    await windowsProtocol.replicaPeerReady(macbook.deviceId);
    // Allow microtasks from non-reply replica_heads re-subscription to settle.
    await new Promise((resolve) => setTimeout(resolve, 20));

    await windowsProtocol.publishStream({
      conversationId: "assistant-companion",
      runId: "run-main",
      messageId: "msg-main",
      streamSequence: 1,
      kind: "text",
      text: "Main chat stream token",
    });
    await windowsProtocol.publishStream({
      conversationId: "assistant-companion:task:w1",
      runId: "run-worker",
      messageId: "msg-worker",
      streamSequence: 1,
      kind: "text",
      text: "Worker stream token",
    });

    expect(receivedOnMacbook.map((delta) => [delta.conversationId, delta.text])).toEqual([
      ["assistant-companion", "Main chat stream token"],
      ["assistant-companion:task:w1", "Worker stream token"],
    ]);
  });

  it("answers request_recent_history with the newest flat turns", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const host = await createPairingIdentity("warm-host");
    const client = await createPairingIdentity("warm-browser");
    const service = hostService({
      repository: new InMemoryExecutorStore(),
      harness: new InstantHarness(),
      hostDeviceId: host.deviceId,
    });
    const metadata = await service.initialize();
    const paired: PairedDeviceRecord = {
      deviceId: client.deviceId,
      hostDeviceId: host.deviceId,
      pairingEpoch: "warm-pair",
      signingPublicKey: JSON.stringify(client.publicKey),
      pairedAt: now.toISOString(),
    };
    const sent: ConversationWorkspaceEnvelope[] = [];
    const protocol = new ConversationWorkspaceHostProtocol({
      hostIdentity: host,
      service,
      getPairedDevice: async () => paired,
      listPairedDevices: async () => [paired],
      send: async (envelope) => { sent.push(envelope); },
      readRecentHistory: async (conversationId, maxItems) => {
        expect(conversationId).toBe("assistant-companion");
        expect(maxItems).toBe(40);
        return [{
          messageId: "m1", nodeId: "n1", role: "user", text: "hello", status: "final",
          createdAt: now.toISOString(), displayOrdinal: 1, runId: null,
          authorDeviceId: client.deviceId, authorDeviceName: "Browser",
          executorDeviceId: null, executorDeviceName: null,
        }];
      },
      now: () => now,
    });

    await protocol.handleEnvelope(await signConversationWorkspaceEnvelope(client, {
      targetDeviceId: host.deviceId,
      pairingEpoch: paired.pairingEpoch!,
      hostEpoch: metadata.hostEpoch,
      issuedAt: now,
      payload: {
        kind: "request_recent_history",
        requestId: "warm-1",
        conversationId: "assistant-companion",
        maxItems: 40,
      },
    }));

    const reply = sent.find((envelope) => envelope.payload.kind === "recent_history");
    expect(reply?.payload).toMatchObject({
      kind: "recent_history",
      requestId: "warm-1",
      conversationId: "assistant-companion",
      messages: [expect.objectContaining({ messageId: "m1", text: "hello" })],
    });
  });
});
