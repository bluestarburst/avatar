import { NativeCallSpeech } from "./nativeCallSpeech.js";
import { NativeCallStream } from "./nativeCallStream.js";
import { spokenText } from "@assistant/core/browser";
import type { PermissionDecision } from "@assistant/adapters/browser";
import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  DEFAULT_AGENT_ID,
  mainThreadId,
  HistoryReplication, isReplicationPayload,
  type HistoryReplicationOptions,
  signConversationWorkspaceEnvelope,
  verifyConversationWorkspaceEnvelope,
  type HostMaintenanceRequest, type HostMaintenanceResult,
  type ConversationWorkspaceEnvelope,
  type ConversationWorkspacePayload,
  ConversationWorkspaceRepositoryError,
  type PairingIdentity,
  type PairedDeviceRecord,
  type AgentScreenFrame,
  type ToolResultImageRequest,
  type MarkdownReportRequest,
  type MessageSpeechRequest, type MessageSpeechBinding, speechDigest, validateMessageSpeech,
  type CallSpeechFrame, CallSpeechQueue, callSpeechChunks, encodeCallSpeechPcm, CALL_SPEECH_SAMPLE_RATE, CALL_SPEECH_CHANNELS,
  type MessageSpeechVoiceStatus,
  type VoiceCallRequest, type VoiceCallState,
} from "@assistant/core/conversation";
import type {
  ConversationHostService,
  ConversationStreamProjection,
} from "./conversationHostService.js";
import { conversationStreamDelta } from "./conversationHostService.js";
import { traceStreamDelta } from "./dispatchTrace.js";
import { VoiceCallFailure } from "./voiceCallFailure.js";
import {
  ConversationRequestRateLimiter,
  ConversationRequestRateLimitError,
} from "./conversationRequestRateLimiter.js";

export interface ConversationWorkspaceHostProtocolOptions {
  replication?: Omit<HistoryReplicationOptions, "identity" | "consume">;
  controlVoiceCall?(request: VoiceCallRequest): Promise<VoiceCallState>;
  hostIdentity: PairingIdentity;
  service: ConversationHostService;
  getPairedDevice(deviceId: string): Promise<PairedDeviceRecord | undefined>;
  listPairedDevices(): Promise<PairedDeviceRecord[]>;
  send(envelope: ConversationWorkspaceEnvelope): Promise<void>;
  maintainHost?(request: HostMaintenanceRequest, actor: PairedDeviceRecord): Promise<HostMaintenanceResult>;
  finishHostMaintenance?(operationId: string, actor: PairedDeviceRecord, cancel: boolean): Promise<void>;

  sendAgentScreenFrame?(targetDeviceId: string, frame: AgentScreenFrame): Promise<void>;
  prepareMessageSpeech?(model: MessageSpeechRequest["model"]): Promise<void>;
  /** Reads, and with `install`, starts the host's built-in voice download without awaiting it. */
  ensureMessageSpeechVoice?(model: MessageSpeechRequest["model"], install: boolean): Promise<MessageSpeechVoiceStatus>;
  renderMessageSpeech?(request: MessageSpeechRequest, text: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  sendMessageSpeech?(targetDeviceId: string, binding: MessageSpeechBinding, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void>;
  /** Pocket in-call audio from Hermes speak-stream. `fallback` means no PCM was produced. */
  streamCallSpeech?(request: MessageSpeechRequest, text: string, signal: AbortSignal, onPcm: (pcm: Uint8Array) => Promise<void>): Promise<"streamed" | "fallback">;
  sendCallSpeech?(targetDeviceId: string, frame: CallSpeechFrame): Promise<void>;
  /** The signed-in principal. Call-speech frames must match the phone's account. */
  accountId?: string;
  sendMarkdownReport?(targetDeviceId: string, request: MarkdownReportRequest, hostEpoch: string, signal: AbortSignal): Promise<void>;
  sendToolResultImage?(targetDeviceId: string, request: ToolResultImageRequest, hostEpoch: string, signal: AbortSignal): Promise<void>;
  onPeerStreamDelta?(delta: Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>): void;
  /** Newest flat turns for browser warm history (not full replica sync). */
  readRecentHistory?(
    conversationId: string,
    maxItems: number,
  ): Promise<Extract<ConversationWorkspacePayload, { kind: "recent_history" }>["messages"]>;
  now?: () => Date;
  requestRateLimiter?: ConversationRequestRateLimiter;
}

type StreamDelta = Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>;
interface QueuedStreamDelta { delta: StreamDelta; settle: () => void }

/**
 * Product-protocol owner for the Assistant host.
 *
 * OpenRTC owns admission, protected carriage, and reconnect. This service only
 * validates signed Assistant envelopes, applies authorized product actions,
 * and projects durable host state back over an already admitted channel.
 */
export class ConversationWorkspaceHostProtocol {
  private readonly hostIdentity: PairingIdentity;
  private readonly service: ConversationHostService;
  private readonly getPairedDevice: ConversationWorkspaceHostProtocolOptions["getPairedDevice"];
  private readonly listPairedDevices: ConversationWorkspaceHostProtocolOptions["listPairedDevices"];
  private readonly send: ConversationWorkspaceHostProtocolOptions["send"];
  private readonly sendAgentScreenFrame?: ConversationWorkspaceHostProtocolOptions["sendAgentScreenFrame"];
  private readonly prepareMessageSpeech?: ConversationWorkspaceHostProtocolOptions["prepareMessageSpeech"];
  private readonly ensureMessageSpeechVoice?: ConversationWorkspaceHostProtocolOptions["ensureMessageSpeechVoice"];
  private readonly controlVoiceCall?: ConversationWorkspaceHostProtocolOptions["controlVoiceCall"];
  private voiceCall?: { deviceId: string; callId: string; conversationId: string;
    epoch: string; model: "pocket" | "omnivoice"; nativeAudio?: boolean; stream?: NativeCallStream; runs: Map<string, NativeCallSpeech>;
    interrupted: AbortController; speech: Promise<void>; ahead: Promise<void>; playback: Promise<void> };

  async acceptVoiceStream(deviceId: string, link: ConstructorParameters<typeof NativeCallStream>[0]) {
    const owner = this.voiceCall;
    if (!owner?.nativeAudio || owner.deviceId !== deviceId || owner.stream || !this.controlVoiceCall)
      throw new Error("No matching signed call");
    const identity = {callId: owner.callId, conversationId: owner.conversationId};
    const stream = new NativeCallStream(link, identity, this.controlVoiceCall, async () => {
      const device = await this.requireCurrentPairing(deviceId);
      if (this.voiceCall !== owner || device.pairingEpoch !== owner.epoch) throw new Error("Call retired");
    });
    owner.stream = stream;
    stream.onInterrupted = () => {
      owner.runs.clear();
      owner.interrupted.abort();
      owner.interrupted = new AbortController();
    };
    try { await stream.run(); }
    finally {
      if (this.voiceCall === owner) {
        this.voiceCall = undefined;
        await this.controlVoiceCall({...identity, action: "stop"}).catch(() => {});
      }
    }
  }

  private queueVoiceText(runId: string, conversationId: string, messageId: string, text: string, final: boolean) {
    const owner = this.voiceCall;
    const stream = owner?.stream;
    const turn = owner?.runs.get(runId);
    if (!owner || !stream || !turn || owner.conversationId !== conversationId) return;
    for (const phrase of turn.push(messageId, text, final)) {
      const signal = AbortSignal.any([stream.signal, owner.interrupted.signal]);
      const clip = new CallSpeechQueue();
      // Generate one phrase ahead while the phone plays the preceding one.
      const ready = Promise.all([owner.speech, owner.ahead]);
      owner.speech = ready.then(() => this.generateCallPhrase(owner, messageId, phrase.text, clip, signal))
        .catch(error => clip.fail(error instanceof Error ? error : new Error(String(error))));
      owner.ahead = owner.playback;
      owner.playback = owner.playback.then(() => stream.play(phrase, clip, signal)).catch(() => stream.close());
    }
  }

  /** Pocket's audio is forwarded as it is generated. A voice that cannot stream sends the whole phrase. */
  private async generateCallPhrase(owner: { callId: string; conversationId: string; model: "pocket" | "omnivoice" },
    messageId: string, text: string, clip: CallSpeechQueue, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const request = { requestId: crypto.randomUUID(), conversationId: owner.conversationId, messageId,
      textDigest: await speechDigest(new TextEncoder().encode(text)), model: owner.model, speed: 1, callId: owner.callId };
    if (owner.model === "pocket" && await this.streamCallSpeech?.(request, text, signal, async pcm => clip.append(pcm)) === "streamed") {
      clip.complete();
      return;
    }
    if (!this.renderMessageSpeech) throw new Error("Speech is unavailable.");
    await clip.wav(await this.renderMessageSpeech(request, text, signal));
  }

  async speakCallReply(run: {runId: string; conversationId: string; assistantMessageId: string}) {
    const owner = this.voiceCall;
    if (!owner?.stream || owner.conversationId !== run.conversationId || !owner.runs.has(run.runId)) return;
    try {
      const reply = await this.service.savedReply(run.conversationId, run.assistantMessageId);
      if (owner === this.voiceCall && reply?.role === "assistant" && reply.status === "final")
        this.queueVoiceText(run.runId, run.conversationId, run.assistantMessageId, reply.text, true);
    } catch { owner.stream.close(); }
    finally { owner.runs.delete(run.runId); }
  }
  private readonly voiceCallIds = new Set<string>();
  private speechWarming = false;
  private readonly maintainHost?: ConversationWorkspaceHostProtocolOptions["maintainHost"];
  private readonly finishHostMaintenance?: ConversationWorkspaceHostProtocolOptions["finishHostMaintenance"];
  private readonly renderMessageSpeech?: ConversationWorkspaceHostProtocolOptions["renderMessageSpeech"];
  private readonly sendMessageSpeech?: ConversationWorkspaceHostProtocolOptions["sendMessageSpeech"];
  private readonly sendMarkdownReport?: ConversationWorkspaceHostProtocolOptions["sendMarkdownReport"];
  private readonly sendToolResultImage?: ConversationWorkspaceHostProtocolOptions["sendToolResultImage"];
  private readonly onPeerStreamDelta?: ConversationWorkspaceHostProtocolOptions["onPeerStreamDelta"];
  private readonly readRecentHistory?: ConversationWorkspaceHostProtocolOptions["readRecentHistory"];
  private readonly now: () => Date;
  private readonly replication?: HistoryReplication;
  private readonly replicationOptions?: ConversationWorkspaceHostProtocolOptions["replication"];
  private readonly requestRateLimiter: ConversationRequestRateLimiter;
  private readonly subscriptions = new Map<string, Set<string>>();
  private readonly peerSubscriptions = new Map<string, Set<string>>();
  /** Live reply pieces not yet sent, per device. An entry exists only while its queue is draining. */
  private readonly streamQueues = new Map<string, QueuedStreamDelta[]>();
  private readonly activePeerConversations = new Set<string>();
  private readonly cancelledSpeech = new Set<string>();
  private readonly resultTransfers = new Map<string, { deviceId: string; conversationId: string; controller: AbortController; speech?: boolean; callId?: string }>();
  private readonly streamCallSpeech?: ConversationWorkspaceHostProtocolOptions["streamCallSpeech"];
  private readonly sendCallSpeech?: ConversationWorkspaceHostProtocolOptions["sendCallSpeech"];
  private readonly accountId?: string;

  /** Retire input authorization only on the native voice owner's terminal fact. */
  releaseVoiceCall(sessionId?: string): void {
    if (sessionId && this.voiceCall?.callId === sessionId) { this.voiceCall.stream?.close(); this.voiceCall = undefined; }
  }

  /** Forward live caller words to the paired device that owns this call. */
  voiceCallPartial(callId: string, text: string): void {
    const owner = this.voiceCall;
    if (!owner || owner.callId !== callId) return;
    void (async () => {
      try {
        const device = await this.requireCurrentPairing(owner.deviceId);
        if (this.voiceCall !== owner) return;
        await this.sendPayload(device, { kind: "voice_call_partial", callId, text: text.slice(0, 8000) });
      } catch {
        // Live partials are best effort; the final transcript is authoritative.
      }
    })();
  }

  /** Native STT retains the caller's authority; never promote phone speech to
   * a host-authored prompt, especially after pairing or membership revocation. */
  async submitVoiceTranscript(callId: string, text: string): Promise<void> {
    const owner = this.voiceCall;
    if (!owner || owner.callId !== callId || !text.trim() || text.length > 16_000) throw new Error("The call has ended.");
    await this.requireCurrentPairing(owner.deviceId);
    if (this.voiceCall !== owner || owner.conversationId !== mainThreadId(DEFAULT_AGENT_ID)) throw new Error("The call has ended.");
    const turn = await this.service.submitLocalTurn(owner.conversationId, text.trim(), callId);
    if (owner.stream && turn) owner.runs.set(turn.runId, new NativeCallSpeech());
  }

  constructor(options: ConversationWorkspaceHostProtocolOptions) {
    this.hostIdentity = options.hostIdentity;
    this.service = options.service;
    this.getPairedDevice = options.getPairedDevice;
    this.listPairedDevices = options.listPairedDevices;
    this.send = options.send;
    this.sendAgentScreenFrame = options.sendAgentScreenFrame;
    this.sendToolResultImage = options.sendToolResultImage;
    this.sendMarkdownReport = options.sendMarkdownReport;
    this.onPeerStreamDelta = options.onPeerStreamDelta;
    this.readRecentHistory = options.readRecentHistory;
    this.prepareMessageSpeech = options.prepareMessageSpeech;
    this.ensureMessageSpeechVoice = options.ensureMessageSpeechVoice;
    this.controlVoiceCall = options.controlVoiceCall;
    this.renderMessageSpeech = options.renderMessageSpeech;
    this.sendMessageSpeech = options.sendMessageSpeech;
    this.streamCallSpeech = options.streamCallSpeech;
    this.sendCallSpeech = options.sendCallSpeech;
    this.accountId = options.accountId;
    this.maintainHost = options.maintainHost;
    this.finishHostMaintenance = options.finishHostMaintenance;
    this.now = options.now ?? (() => new Date());
    this.requestRateLimiter = options.requestRateLimiter
      ?? new ConversationRequestRateLimiter({ nowMs: () => this.now().getTime() });
    if (options.replication) {
      this.replicationOptions = options.replication;
      this.replication = new HistoryReplication({
        ...options.replication,
        identity: this.hostIdentity,
        consume: (deviceId, payload) => this.requestRateLimiter.consume(deviceId, payload),
      });
    }

  }

  /** Called by the existing OpenRTC readiness observer. */
  async replicaPeerReady(deviceId: string): Promise<void> {
    await this.replication?.peerReady(deviceId);
    for (const conversationId of this.activePeerConversations) {
      await this.sendPeerSubscription(deviceId, "subscribe_conversation", conversationId).catch(() => undefined);
    }
  }

  /** Keep settled desktop peers subscribed to the conversation(s) currently open here. */
  async setActivePeerConversation(
    conversationId: string | undefined,
    secondaryConversationId?: string | undefined,
  ): Promise<void> {
    const next = new Set<string>();
    if (conversationId) next.add(conversationId);
    if (secondaryConversationId) next.add(secondaryConversationId);
    const removed = [...this.activePeerConversations].filter(id => !next.has(id));
    const added = [...next].filter(id => !this.activePeerConversations.has(id));
    if (!removed.length && !added.length) return;
    this.activePeerConversations.clear();
    for (const id of next) this.activePeerConversations.add(id);
    const peers = this.replicationOptions?.settledDeviceIds() ?? [];
    if (!peers.length) return;
    await Promise.allSettled(peers.flatMap((deviceId) => [
      ...removed.map(id => this.sendPeerSubscription(deviceId, "unsubscribe_conversation", id)),
      ...added.map(id => this.sendPeerSubscription(deviceId, "subscribe_conversation", id)),
    ]));
  }

  private async sendPeerSubscription(
    deviceId: string,
    kind: "subscribe_conversation" | "unsubscribe_conversation",
    conversationId: string,
  ): Promise<void> {
    if (!this.replicationOptions || this.replicationOptions.streamsConversations?.(deviceId) === false) return;
    const peer = this.replicationOptions.settledPeer(deviceId);
    if (!peer) return;
    await this.send(await signConversationWorkspaceEnvelope(this.hostIdentity, {
      targetDeviceId: peer.deviceId,
      pairingEpoch: peer.pairingEpoch,
      hostEpoch: this.replicationOptions.store.accountWorkspaceId,
      payload: {
        kind,
        requestId: globalThis.crypto.randomUUID(),
        conversationId,
      },
      issuedAt: this.now(),
    }));
  }

  /** A local replica commit outside a conversation (for example a roster change). */
  async replicaLocalCommitted(): Promise<void> {
    await this.replication?.localCommitted();
  }

  async handleEnvelope(input: ConversationWorkspaceEnvelope): Promise<void> {
    if (isReplicationPayload(input.payload)) {
      await this.replication?.receive(input);
      // A peer's fresh replica_heads handshake arrives after reconnect or host
      // restart (when its in-memory peerSubscriptions map was cleared). Re-send
      // active conversation subscriptions so live streaming resumes automatically.
      if (
        input.payload.kind === "replica_heads"
        && !input.payload.requestId.startsWith("reply:")
        && this.activePeerConversations.size > 0
      ) {
        for (const conversationId of this.activePeerConversations) {
          void this.sendPeerSubscription(input.senderDeviceId, "subscribe_conversation", conversationId).catch(() => undefined);
        }
      }
      return;
    }
    if (
      this.replicationOptions
      && input.hostEpoch === this.replicationOptions.store.accountWorkspaceId
      && (input.payload.kind === "subscribe_conversation"
        || input.payload.kind === "unsubscribe_conversation"
        || input.payload.kind === "stream_delta")
    ) {
      const peer = this.replicationOptions.settledPeer(input.senderDeviceId);
      if (!peer) return;
      const envelope = await verifyConversationWorkspaceEnvelope(input, peer.signingPublicKey, {
        expectedSenderDeviceId: peer.deviceId,
        expectedTargetDeviceId: this.hostIdentity.deviceId,
        expectedPairingEpoch: peer.pairingEpoch,
        expectedHostEpoch: this.replicationOptions.store.accountWorkspaceId,
        now: this.now(),
        ...(input.payload.kind === "stream_delta" ? { maxAgeMs: 60_000 } : {}),
      });
      const payload = envelope.payload;
      if (payload.kind === "stream_delta") {
        try {
          this.requestRateLimiter.consume(peer.deviceId, payload);
        } catch (error) {
          if (error instanceof ConversationRequestRateLimitError) return;
          throw error;
        }
        this.onPeerStreamDelta?.(payload);
        return;
      }
      this.requestRateLimiter.consume(peer.deviceId, payload);
      if (payload.kind === "subscribe_conversation") {
        const subscribers = this.peerSubscriptions.get(payload.conversationId) ?? new Set<string>();
        subscribers.add(peer.deviceId);
        this.peerSubscriptions.set(payload.conversationId, subscribers);
      } else if (payload.kind === "unsubscribe_conversation") {
        this.peerSubscriptions.get(payload.conversationId)?.delete(peer.deviceId);
      }
      return;
    }
    const sender = await this.requireCurrentPairing(input.senderDeviceId);
    const metadata = this.requireMetadata();
    const envelope = await verifyConversationWorkspaceEnvelope(
      input,
      parseSigningKey(sender.signingPublicKey),
      {
        expectedSenderDeviceId: sender.deviceId,
        expectedTargetDeviceId: this.hostIdentity.deviceId,
        expectedPairingEpoch: sender.pairingEpoch,
        expectedHostEpoch: metadata.hostEpoch,
        now: this.now(),
        ...(input.protocolVersion !== ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION
          && input.payload.kind === "decide_approval" ? { maxAgeMs: 30_000 } : {}),
      },
    );

    try {
      this.requestRateLimiter.consume(sender.deviceId, envelope.payload);
      await this.dispatch(envelope, sender);
    } catch (error) {
      await this.sendError(sender, envelope.payload, classifyError(error),
        error instanceof MessageSpeechFailure ? SAFE_SPEECH_ERROR_MESSAGES[error.stage]
          : error instanceof VoiceCallFailure ? error.message : undefined);
    }
  }

  private abortCallSpeech(callId: string): void {
    for (const transfer of this.resultTransfers.values()) {
      if (transfer.callId === callId) transfer.controller.abort();
    }
  }

  /** Returns true when the clause was streamed, or failed after PCM and must not also send a WAV. */
  private async streamClause(deviceId: string, request: MessageSpeechRequest, text: string, controller: AbortController): Promise<boolean> {
    if (!request.callId || request.model !== "pocket" || request.speed !== 1 || !this.accountId
      || !this.streamCallSpeech || !this.sendCallSpeech) return false;
    const owner = this.voiceCall;
    if (!owner || owner.callId !== request.callId || owner.deviceId !== deviceId || owner.conversationId !== request.conversationId) {
      throw new WorkspaceProtocolError("unauthorized", "This device does not own the call.");
    }
    const epoch = this.requireMetadata().hostEpoch;
    let sequence = 0;
    let forwarded = false;
    const send = async (frame: CallSpeechFrame) => {
      if (controller.signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
      await this.sendCallSpeech!(deviceId, frame);
    };
    try {
      const outcome = await this.streamCallSpeech(request, text, controller.signal, async (pcm) => {
        if (controller.signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
        if (!forwarded) {
          await send({
            type: "start", sequence: sequence++, callId: request.callId!, requestId: request.requestId,
            messageId: request.messageId, conversationId: request.conversationId, accountId: this.accountId!,
            hostEpoch: epoch, textDigest: request.textDigest, ...(request.range ? { range: request.range } : {}),
            sampleRate: CALL_SPEECH_SAMPLE_RATE, channels: CALL_SPEECH_CHANNELS,
          });
        }
        forwarded = true;
        for (const chunk of callSpeechChunks(pcm)) {
          await send({
            type: "pcm", sequence: sequence++, callId: request.callId!, requestId: request.requestId,
            messageId: request.messageId, pcm: encodeCallSpeechPcm(chunk),
          });
        }
      });
      if (controller.signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
      if (outcome === "fallback") {
        if (forwarded) throw new Error("Speech stream failed.");
        return false;
      }
      await send({
        type: "end", sequence: sequence++, callId: request.callId, requestId: request.requestId, messageId: request.messageId,
      });
      await this.sendPayload(await this.requireCurrentPairing(deviceId), { ...request, kind: "message_speech_streamed" });
      return true;
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      if (!forwarded) return false;
      await send({
        type: "error", sequence: sequence++, callId: request.callId, requestId: request.requestId,
        messageId: request.messageId, message: "Speech stopped.",
      }).catch(() => undefined);
      throw new MessageSpeechFailure("generation");
    }
  }

  private async resolveSpeechText(payload: MessageSpeechRequest): Promise<string> {
    const message = await this.service.savedReply(payload.conversationId, payload.messageId);
    const text = message?.status === "final" || message?.status === "streaming" ? message.text : undefined;
    const range = payload.range;
    const selected = text === undefined ? undefined : range ? text.slice(range.start, range.end) : text;
    // An agent's unprompted message is logged as a system turn; it can be read out too.
    if (!message || message.role === "user" || (!range && message.status !== "final") || text === undefined || text.length > 20_000
      || (range && (range.start >= range.end || range.end > text.length || range.end - range.start > 1500))
      || !selected?.trim() || await speechDigest(new TextEncoder().encode(selected)) !== payload.textDigest) {
      throw new WorkspaceProtocolError("not_found", "This assistant message is unavailable for speech.");
    }
    return selected;
  }

  /** A local commit: replication carries it to the paired devices. */
  async publishCommitted(): Promise<void> {
    await this.replication?.localCommitted();
  }

  /**
   * Hand one live piece of a reply to every device watching the conversation.
   * Each device has its own ordered queue, so a slow or sleeping one delays
   * neither the others nor the reply. The promise settles once this piece has
   * been sent or dropped everywhere; the turn itself must not wait for it.
   */
  async publishStream(event: ConversationStreamProjection): Promise<void> {
    if (event.kind === "text" && event.text)
      this.queueVoiceText(event.runId, event.conversationId, event.messageId, event.text, false);
    const watching = new Set([
      ...this.subscriptions.get(event.conversationId) ?? [],
      ...this.replicationOptions ? this.peerSubscriptions.get(event.conversationId) ?? [] : [],
    ]);
    if (!watching.size) return;
    const delta = conversationStreamDelta(event, this.now().toISOString());
    traceStreamDelta("stream.publish", delta);
    await Promise.all([...watching].map(deviceId => new Promise<void>((settle) => {
      const queue = this.streamQueues.get(deviceId);
      if (queue) {
        queue.push({ delta, settle });
        return;
      }
      const started = [{ delta, settle }];
      this.streamQueues.set(deviceId, started);
      void this.drainStream(deviceId, started);
    })));
  }

  private async drainStream(deviceId: string, queue: QueuedStreamDelta[]): Promise<void> {
    for (let next = queue[0]; next; next = queue[0]) {
      try {
        await this.sendStreamDelta(deviceId, next.delta);
        queue.shift();
        next.settle();
      } catch {
        // Live pieces are ephemeral and replication carries the saved reply.
        // Whatever piled up behind a device that cannot be reached would wait
        // out the same timeout one piece at a time, so it goes too.
        for (const missed of queue.splice(0)) missed.settle();
      }
    }
    this.streamQueues.delete(deviceId);
  }

  private async sendStreamDelta(deviceId: string, delta: StreamDelta): Promise<void> {
    if (this.subscriptions.get(delta.conversationId)?.has(deviceId)) {
      const device = await this.getPairedDevice(deviceId);
      if (isCurrentPairing(device)) await this.sendPayload(device, delta);
      return;
    }
    const replication = this.replicationOptions;
    if (!replication || !this.peerSubscriptions.get(delta.conversationId)?.has(deviceId)) return;
    const peer = replication.settledPeer(deviceId);
    if (!peer) return;
    await this.send(await signConversationWorkspaceEnvelope(this.hostIdentity, {
      targetDeviceId: peer.deviceId,
      pairingEpoch: peer.pairingEpoch,
      hostEpoch: replication.store.accountWorkspaceId,
      payload: delta,
      issuedAt: this.now(),
    }));
  }

  async publishAgentScreenFrame(frame: AgentScreenFrame): Promise<number> {
    if (!this.sendAgentScreenFrame) return 0;
    const interested = this.subscriptions.get(frame.conversationId);
    if (!interested?.size) return 0;
    const sent = await Promise.all([...interested].map(async (deviceId) => {
      const device = await this.getPairedDevice(deviceId);
      if (!isCurrentPairing(device)) return false;
      await this.sendAgentScreenFrame?.(deviceId, frame);
      return true;
    }));
    return sent.filter(Boolean).length;
  }

  revokeDevice(deviceId: string): void {
    for (const transfer of this.resultTransfers.values()) if (transfer.deviceId === deviceId) transfer.controller.abort();
    for (const subscribers of this.subscriptions.values()) subscribers.delete(deviceId);
    for (const subscribers of this.peerSubscriptions.values()) subscribers.delete(deviceId);
  }

  private async dispatch(
    envelope: ConversationWorkspaceEnvelope,
    sender: PairedDeviceRecord & { pairingEpoch: string },
  ): Promise<void> {
    const payload = envelope.payload;
    if (payload.kind === "voice_call") {
      const request = payload.request;
      if (this.now().getTime() - Date.parse(envelope.issuedAt) > 30_000) throw new WorkspaceProtocolError("invalid_request", "Call input has expired.");
      if (!this.controlVoiceCall) throw new WorkspaceProtocolError("upgrade_required", "Update the host to enable calling.");
      if (request.action === "stop") this.abortCallSpeech(request.callId);
      if (request.action === "start") {
        if (this.voiceCallIds.has(request.callId) && this.voiceCall?.callId !== request.callId) {
          throw new WorkspaceProtocolError("invalid_request", "This call has already ended.");
        }
        if (this.voiceCall && (this.voiceCall.deviceId !== sender.deviceId || this.voiceCall.callId !== request.callId)) {
          throw new WorkspaceProtocolError("assistant_busy", "Another device owns the call.");
        }
        if (this.voiceCall) throw new WorkspaceProtocolError("assistant_busy", "The call already started.");
        this.voiceCall = { deviceId: sender.deviceId, callId: request.callId, conversationId: request.conversationId,
          epoch: sender.pairingEpoch, model: request.model, nativeAudio: request.nativeAudio, runs: new Map(),
          interrupted: new AbortController(), speech: Promise.resolve(), ahead: Promise.resolve(), playback: Promise.resolve() };
        this.voiceCallIds.add(request.callId);
        if (this.voiceCallIds.size > 1024) this.voiceCallIds.delete(this.voiceCallIds.values().next().value!);
      }
      // A native call ends when its stream closes, before the caller's hang-up arrives.
      if (request.action === "stop" && this.voiceCall?.callId !== request.callId) {
        const state = this.voiceCallIds.has(request.callId) ? await this.controlVoiceCall(request) : { active: false, pending: false, status: "Call ended" };
        await this.sendPayload(sender, { kind: "voice_call_state", requestId: payload.requestId, callId: request.callId, state });
        return;
      }
      const owner = this.voiceCall;
      if (!owner || owner.deviceId !== sender.deviceId || owner.callId !== request.callId || owner.conversationId !== request.conversationId) {
        throw new WorkspaceProtocolError("unauthorized", "This device does not own the call.");
      }
      try {
        const state = await this.controlVoiceCall(request);
        await this.requireCurrentPairing(sender.deviceId);
        if (!state.active) this.abortCallSpeech(request.callId);
        if (!state.active && this.voiceCall === owner) this.releaseVoiceCall(owner.callId);
        await this.sendPayload(sender, { kind: "voice_call_state", requestId: payload.requestId, callId: request.callId, state });
      } catch (error) {
        if (request.action === "start" && this.voiceCall === owner) this.voiceCall = undefined;
        // The cause stays in host logs; the caller receives only a fixed message.
        console.warn("[Assistant][voice-call]", request.action, error instanceof VoiceCallFailure ? error.detail ?? error.stage : String(error));
        throw error;
      }
      return;
    }

    if (payload.kind === "prepare_message_speech") {
      if (!this.prepareMessageSpeech) throw new MessageSpeechFailure("unavailable");
      if (this.speechWarming) throw new MessageSpeechFailure("busy");
      this.speechWarming = true;
      const epoch = this.requireMetadata().hostEpoch;
      try {
        await this.prepareMessageSpeech(payload.model);
        await this.requireCurrentPairing(sender.deviceId);
        if (this.requireMetadata().hostEpoch !== epoch) throw new Error("Voice preparation retired.");
        await this.sendPayload(sender, { ...payload, kind: "message_speech_prepared" });
      } finally { this.speechWarming = false; }
      return;
    }

    if (payload.kind === "ensure_message_speech_voice") {
      if (!this.ensureMessageSpeechVoice) throw new WorkspaceProtocolError("upgrade_required", "Update the host to set up voices from this device.");
      const epoch = this.requireMetadata().hostEpoch;
      const status = await this.ensureMessageSpeechVoice(payload.model, payload.install);
      await this.requireCurrentPairing(sender.deviceId);
      if (this.requireMetadata().hostEpoch !== epoch) throw new Error("Voice setup status retired.");
      await this.sendPayload(sender, { kind: "message_speech_voice_status", requestId: payload.requestId,
        conversationId: payload.conversationId, model: payload.model, status });
      return;
    }

    if (payload.kind === "cancel_message_speech") {
      const key = `${sender.deviceId}:${payload.requestId}`;
      this.cancelledSpeech.add(key);
      if (this.cancelledSpeech.size > 128) this.cancelledSpeech.delete(this.cancelledSpeech.values().next().value!);
      const transfer = this.resultTransfers.get(key);
      if (transfer?.conversationId === payload.conversationId && transfer.speech) transfer.controller.abort();
      return;
    }
    if (payload.kind === "request_message_speech") {
      if (!this.renderMessageSpeech || !this.sendMessageSpeech) throw new MessageSpeechFailure("unavailable");
      const key = `${sender.deviceId}:${payload.requestId}`;
      const available = () => this.resultTransfers.size < 8 && !this.resultTransfers.has(key)
        && [...this.resultTransfers.values()].filter(value => value.speech).length < 2;
      if (this.cancelledSpeech.has(key)) throw new Error("Speech request cancelled.");
      if (!available()) throw new MessageSpeechFailure("busy");
      const controller = new AbortController(), epoch = this.requireMetadata().hostEpoch;
      const deadline = setTimeout(() => controller.abort(), 180_000);
      this.resultTransfers.set(key, { deviceId: sender.deviceId, conversationId: payload.conversationId, controller, speech: true, callId: payload.callId });
      const authorized = async () => {
        if (controller.signal.aborted || this.requireMetadata().hostEpoch !== epoch) throw new Error("Speech delivery cancelled.");
        await this.requireCurrentPairing(sender.deviceId);
        if (controller.signal.aborted) throw new Error("Speech delivery cancelled.");
      };
      try {
        await authorized();
        const selected = await this.resolveSpeechText(payload);
        await authorized();
        const { kind: _kind, ...request } = payload;
        const spoken = payload.range ? spokenText(selected) : selected;
        if (await this.streamClause(sender.deviceId, request, spoken, controller)) return;
        let bytes: Uint8Array<ArrayBuffer>;
        try { bytes = await this.renderMessageSpeech(request, spoken, controller.signal); }
        catch (error) {
          const detail = String(error);
          console.warn("[Assistant][message-speech]", payload.model, detail);
          throw new MessageSpeechFailure(detail.includes("Host voice is busy") ? "busy"
            : detail.includes("Set up this voice on your host first") ? "unavailable" : "generation");
        }
        const audio = { assetId: await speechDigest(bytes), byteLength: bytes.byteLength, mimeType: "audio/wav" as const };
        await validateMessageSpeech(audio, bytes);
        await authorized();
        await this.resolveSpeechText(payload);
        try { await this.sendMessageSpeech(sender.deviceId, { ...request, hostEpoch: epoch, audio }, bytes, controller.signal); }
        catch { throw new MessageSpeechFailure("delivery"); }
        await authorized();
        await this.sendPayload(sender, { ...request, kind: "message_speech_sent", audio });
      } finally { clearTimeout(deadline); this.resultTransfers.delete(key); }
      return;
    }

    if (payload.kind === "request_tool_result_image" || payload.kind === "request_markdown_report") {
      if (!(payload.kind === "request_tool_result_image" ? this.sendToolResultImage : this.sendMarkdownReport) || this.resultTransfers.size >= 8) throw new Error("Saved result delivery is unavailable.");
      const key = `${sender.deviceId}:${payload.requestId}`;
      if (this.resultTransfers.has(key)
        || [...this.resultTransfers.values()].filter((value) => value.deviceId === sender.deviceId).length >= 2) {
        throw new Error("Saved result request is already in progress.");
      }
      const message = await this.service.savedReply(payload.conversationId, payload.messageId);
      const available = payload.kind === "request_tool_result_image"
        ? message?.parts.some((part) => part.kind === "tool" && part.toolCallId === payload.toolCallId
          && part.resultImages?.some((image) => image.assetId === payload.image.assetId
            && image.mimeType === payload.image.mimeType && image.byteLength === payload.image.byteLength))
        : message?.parts.some((part) => part.partId === payload.partId && (part.kind === "text" || part.kind === "tool")
          && part.resultReports?.some((report) => report.assetId === payload.report.assetId
            && report.byteLength === payload.report.byteLength && report.title === payload.report.title));
      if (!available) throw new WorkspaceProtocolError("not_found", "Saved result is unavailable.");
      // Recheck after the asynchronous canonical read before reserving a slot.
      if (this.resultTransfers.size >= 8 || this.resultTransfers.has(key)
        || [...this.resultTransfers.values()].filter((value) => value.deviceId === sender.deviceId).length >= 2) {
        throw new Error("Saved result delivery is already in progress.");
      }
      const controller = new AbortController();
      this.resultTransfers.set(key, { deviceId: sender.deviceId, conversationId: payload.conversationId, controller });
      try {
        await this.requireCurrentPairing(sender.deviceId);
        const epoch = this.requireMetadata().hostEpoch;
        if (payload.kind === "request_tool_result_image") {
          const { kind: _kind, ...imageRequest } = payload;
          await this.sendToolResultImage!(sender.deviceId, imageRequest, epoch, controller.signal);
        } else {
          const { kind: _kind, ...reportRequest } = payload;
          await this.sendMarkdownReport!(sender.deviceId, reportRequest, epoch, controller.signal);
        }
        if (controller.signal.aborted) throw new Error("Saved result delivery cancelled.");
        await this.requireCurrentPairing(sender.deviceId);
        await this.sendPayload(sender, payload.kind === "request_tool_result_image"
          ? { ...payload, kind: "tool_result_image_sent" } : { ...payload, kind: "markdown_report_sent" });
      } finally { this.resultTransfers.delete(key); }
      return;
    }

    if (payload.kind === "request_host_maintenance") {
      if (!this.maintainHost || !this.finishHostMaintenance) throw new WorkspaceProtocolError("upgrade_required", "Host updates are unavailable.");
      const request = payload.request;
      const executing = request.action === "execute";
      if (executing) {
        try { this.service.beginAppMaintenance(); } catch { throw new WorkspaceProtocolError("assistant_busy", "Host maintenance is busy."); }
      }
      let armed = false;
      try {
        const result = await this.maintainHost(request, sender);
        armed = executing && result.phase === "restarting";
        const currentPairing = await this.requireCurrentPairing(sender.deviceId);
        if (currentPairing.pairingEpoch !== sender.pairingEpoch || currentPairing.signingPublicKey !== sender.signingPublicKey) {
          throw new WorkspaceProtocolError("revoked", "The pairing changed during maintenance.");
        }
        // The client already acknowledged preparation by sending Execute.
        // Report restart intent before installers (notably Windows) exit.
        await this.sendPayload(sender, { kind: "host_maintenance_result", requestId: payload.requestId, result });
        if (armed && request.action === "execute") {
          await this.finishHostMaintenance(request.operationId, sender, false);
          armed = false;
        }
      } finally {
        try {
          if (armed && request.action === "execute") await this.finishHostMaintenance(request.operationId, sender, true);
        } finally { if (executing) this.service.endAppMaintenance(); }
      }
      return;
    }

    if (payload.kind === "request_memory") {
      const result = await this.service.controlMemory(
        payload.conversationId,
        payload.request,
      );
      await this.sendPayload(sender, {
        kind: "memory_result",
        requestId: payload.requestId,
        conversationId: payload.conversationId,
        result,
      });
      return;
    }

    if (payload.kind === "request_recent_history") {
      if (!this.readRecentHistory) {
        throw new WorkspaceProtocolError("upgrade_required", "Update the host to sync recent chat history.");
      }
      const messages = await this.readRecentHistory(payload.conversationId, payload.maxItems);
      await this.sendPayload(sender, {
        kind: "recent_history",
        requestId: payload.requestId,
        conversationId: payload.conversationId,
        messages,
      });
      return;
    }

    if (payload.kind === "subscribe_conversation") {
      const subscribers = this.subscriptions.get(payload.conversationId) ?? new Set<string>();
      subscribers.add(sender.deviceId);
      this.subscriptions.set(payload.conversationId, subscribers);
      return;
    }

    if (payload.kind === "unsubscribe_conversation") {
      this.subscriptions.get(payload.conversationId)?.delete(sender.deviceId);
      return;
    }

    if (payload.kind === "cancel_run") {
      const result = await this.service.cancelRun({
        conversationId: payload.conversationId,
        runId: payload.runId,
        reason: payload.reason ?? undefined,
        cancelledAtMs: this.now().getTime(),
      });
      await this.sendPayload(sender, {
        kind: "mutation_ack",
        ackId: globalThis.crypto.randomUUID(),
        commandId: payload.commandId,
        conversationId: payload.conversationId,
        action: "run.cancelled",
        subjectDigest: envelope.payloadDigest,
        acknowledgedAt: this.now().toISOString(),
      });
      if (result.run.state === "cancelling") {
        await this.service.abortRunAfterCancellationAck(payload.conversationId, payload.runId);
      }
      return;
    }

    if (payload.kind === "decide_approval") {
      if (envelope.protocolVersion !== ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION
        && !this.replication?.hasSettledPeer(sender.deviceId)) {
        throw new WorkspaceProtocolError("unauthorized", SAFE_WORKSPACE_ERROR_MESSAGES.unauthorized);
      }
      await this.service.decideApproval(
        {
          commandId: payload.commandId,
          subjectDigest: envelope.payloadDigest,
          conversationId: payload.conversationId,
          runId: payload.runId,
          permissionRequestId: payload.permissionRequestId,
          approvalSubjectDigest: payload.approvalSubjectDigest,
          senderDeviceId: sender.deviceId,
          decision: payload.decision,
          decidedAtMs: Date.parse(envelope.issuedAt),
        },
        permissionDecision(payload.decision),
      );
      await this.sendPayload(sender, {
        kind: "mutation_ack",
        ackId: globalThis.crypto.randomUUID(),
        commandId: payload.commandId,
        conversationId: payload.conversationId,
        action: "approval.applied",
        subjectDigest: envelope.payloadDigest,
        acknowledgedAt: this.now().toISOString(),
      });
      return;
    }

    throw new Error(`Host cannot accept response payload ${payload.kind}.`);
  }

  private async sendError(
    sender: PairedDeviceRecord,
    request: ConversationWorkspacePayload,
    code: Extract<ConversationWorkspacePayload, { kind: "workspace_error" }>["code"],
    safeMessage?: string,
  ): Promise<void> {
    await this.sendPayload(sender, {
      kind: "workspace_error",
      requestId: "requestId" in request ? request.requestId : null,
      commandId: "commandId" in request ? request.commandId : null,
      conversationId: "conversationId" in request ? request.conversationId : null,
      code,
      message: request.kind === "request_host_maintenance"
        ? code === "assistant_busy" ? "The host is working. Finish active tasks and voice sessions before restarting."
          : code === "upgrade_required" ? "Update this host locally once to enable remote app updates."
          : SAFE_WORKSPACE_ERROR_MESSAGES[code]
        : safeMessage ?? SAFE_WORKSPACE_ERROR_MESSAGES[code],
      retryable:
        code === "rate_limited"
        || code === "internal_error",
      emittedAt: this.now().toISOString(),
    });
  }

  private async sendPayload(
    target: PairedDeviceRecord,
    payload: ConversationWorkspacePayload,
  ): Promise<void> {
    if (!isCurrentPairing(target)) {
      throw new Error("Cannot send a protected conversation response to a revoked pairing.");
    }
    const metadata = this.requireMetadata();
    await this.send(await signConversationWorkspaceEnvelope(this.hostIdentity, {
      targetDeviceId: target.deviceId,
      pairingEpoch: target.pairingEpoch,
      hostEpoch: metadata.hostEpoch,
      payload,
      issuedAt: this.now(),
    }));
  }

  private async requireCurrentPairing(
    deviceId: string,
  ): Promise<PairedDeviceRecord & { pairingEpoch: string }> {
    const paired = await this.getPairedDevice(deviceId);
    if (!isCurrentPairing(paired) || paired.hostDeviceId !== this.hostIdentity.deviceId) {
      throw new Error("The sender does not have a current pairing with this host.");
    }
    return paired;
  }

  private async listCurrentPairedDevices(): Promise<PairedDeviceRecord[]> {
    return (await this.listPairedDevices()).filter((device) =>
      isCurrentPairing(device) && device.hostDeviceId === this.hostIdentity.deviceId);
  }

  private requireMetadata() {
    const metadata = this.service.workspaceMetadata;
    if (!metadata) throw new Error("Conversation workspace host is not initialized.");
    if (metadata.hostDeviceId !== this.hostIdentity.deviceId) {
      throw new Error("Conversation workspace host identity does not match its database.");
    }
    return metadata;
  }
}

function parseSigningKey(value: string): JsonWebKey {
  const parsed = JSON.parse(value) as JsonWebKey;
  if (
    parsed.kty !== "EC"
    || parsed.crv !== "P-256"
    || typeof parsed.x !== "string"
    || typeof parsed.y !== "string"
  ) {
    throw new Error("Paired device signing key is invalid.");
  }
  return parsed;
}

function isCurrentPairing(
  device: PairedDeviceRecord | undefined,
): device is PairedDeviceRecord & { pairingEpoch: string } {
  return Boolean(device && !device.revokedAt && device.pairingEpoch);
}

function permissionDecision(
  decision: Extract<ConversationWorkspacePayload, { kind: "decide_approval" }>["decision"],
): PermissionDecision {
  if (decision === "cancel") return { outcome: "cancelled" };
  return {
    outcome: "selected",
    optionId: decision,
  };
}

function classifyError(
  error: unknown,
): Extract<ConversationWorkspacePayload, { kind: "workspace_error" }>["code"] {
  if (error instanceof WorkspaceProtocolError) return error.code;
  if (error instanceof VoiceCallFailure) return error.code;
  if (error instanceof ConversationWorkspaceRepositoryError) return error.code;
  if (error instanceof ConversationRequestRateLimitError) return "rate_limited";
  return "internal_error";
}

type WorkspaceErrorCode = Extract<
  ConversationWorkspacePayload,
  { kind: "workspace_error" }
>["code"];

const SAFE_WORKSPACE_ERROR_MESSAGES: Record<WorkspaceErrorCode, string> = {
  upgrade_required: "This device must update before it can use the conversation workspace.",
  invalid_request: "The conversation request is invalid.",
  unauthorized: "This device is not authorized for the requested conversation.",
  revoked: "This device pairing has been revoked.",
  not_found: "The requested conversation resource was not found.",
  conflict: "The conversation changed before this request could be applied.",
  assistant_busy: "The Assistant is already responding on another device.",
  stale_head: "This conversation changed on another device. Your draft was preserved; review it before sending.",
  stale_host_epoch: "The paired host identity has changed and must be refreshed.",
  cursor_gap: "Conversation history has a gap and must be refreshed.",
  rate_limited: "Conversation requests are temporarily limited. Please try again.",
  storage_full: "The host does not have enough storage to complete this request.",
  snapshot_required: "Conversation history must be refreshed from a host snapshot.",
  subscription_reset_required: "The live conversation subscription must be refreshed.",
  internal_error: "The host could not complete the conversation request.",
};

class WorkspaceProtocolError extends Error {
  constructor(
    readonly code: WorkspaceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceProtocolError";
  }
}

const SAFE_SPEECH_ERROR_MESSAGES = {
  unavailable: "Set up the selected voice in Voice settings on your host, then try again.",
  busy: "Your host is preparing another voice reply. Try again when it finishes.",
  generation: "Your host could not generate speech. Check Voice settings on the host.",
  delivery: "Speech was generated, but could not be delivered to this device. Check your host connection and try again.",
} as const;

class MessageSpeechFailure extends Error {
  constructor(readonly stage: keyof typeof SAFE_SPEECH_ERROR_MESSAGES) { super(SAFE_SPEECH_ERROR_MESSAGES[stage]); }
}
