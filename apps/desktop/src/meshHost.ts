import {
  assistantBrowserOpenRtcConfigFromEnv,
  createAssistantBrowserOpenRtcControlPlane,
  createBrowserCapability,
  type BrowserFilesHandlers,
  type BrowserMeshSnapshot,
  type BrowserOpenRtcControlPlaneConfig,
  type BrowserControlPlaneTraceEvent,
  type OpenRtcControlPlaneRuntime
} from "@assistant/core/browser";
import type {
  AgentScreenFrame,
  ConversationDeviceEnrollmentRequest,
  ConversationDeviceEnrollmentResult,
  ConversationWorkspaceEnvelope,
  ConversationWireMessage,
  FilesLink,
  HarnessWireMessage,
  InferenceWireRequest,
  InferenceWireResponse,
} from "@assistant/core/browser";
import { handleInferenceChannelMessage } from "./inferenceChannelHost.js";
import type {
  AssistantDeviceCapabilities,
  CallSpeechFrame,
  MessageSpeechBinding,
  ResultImageTransferBinding,
  ResultReportTransferBinding,
} from "@assistant/core/conversation";
import type { AssistantOpenRtcSession } from "@assistant/core/auth";
type AssistantOpenRtcAuth = AssistantOpenRtcSession["auth"];
import { emitE2eEvent, isE2eEnabled } from "./e2e.js";
import { invoke } from "@tauri-apps/api/core";
import { ownerStartupFailure } from "./ownerObservation.js";

function emitDesktopDeviceTrace(detail: Record<string, string | undefined>): void {
  if (import.meta.env.VITE_ASSISTANT_DEVICE_DEBUG !== "1") return;
  void invoke("assistant_desktop_e2e_event", {
    event: JSON.stringify({ kind: "desktop-device-trace", ...detail }),
  }).catch(() => undefined);
}

function startupDiagnosticTerms(error: unknown): string {
  const terms: string[] = [];
  let cause = error;
  for (let depth = 0; depth < 3 && cause; depth += 1) {
    const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    const words = message.toLowerCase().match(/[a-z]+/gu) ?? [];
    terms.push(...words.filter(word =>
      /^(account|admission|api|assertion|auth|authentication|backend|broker|capability|channel|client|closed|command|configuration|connection|cors|credential|denied|device|duplicate|expired|failed|fetch|forbidden|http|identity|incompatible|initialization|invalid|ipc|key|keychain|metadata|missing|native|network|not|permission|plugin|provider|read|rejected|required|runtime|session|signature|signer|storage|ticket|timeout|token|unauthorized|unavailable|unsupported|url|user|version|watch)$/u.test(word),
    ));
    cause = cause && typeof cause === "object" && "cause" in cause ? cause.cause : undefined;
  }
  return terms.slice(0, 32).join("-");
}

export interface DesktopMeshConfig {
  apiKey: string;
  principalId: string;
  auth: AssistantOpenRtcAuth;
  deviceId: string;
  displayName: string;
  runtime?: OpenRtcControlPlaneRuntime;
}

export type DesktopMeshConnectionPolicy = Pick<BrowserOpenRtcControlPlaneConfig,
  "deviceStartupPolicy" | "approvedConversationPeerDeviceId" | "approvedOpenRtcPeerDeviceId">;

export interface DesktopMeshHostOptions extends DesktopMeshConnectionPolicy {
  llmReady?: boolean;
  hermesReady?: boolean;
  inferenceHostEnabled?: boolean;
  /** Product presence projection for host suggestion; never a tool registry. */
  assistantCapabilities?: AssistantDeviceCapabilities;
  /** When "client", advertise companion presence only — do not claim conversation/harness host. */
  meshRole?: "host" | "client";
  onControlPlaneTrace?: (event: BrowserControlPlaneTraceEvent) => void;
  onConversationMessage?: (message: ConversationWireMessage, openRtcSenderDeviceId?: string) => void | Promise<void>;
  onRemoteActivity?: (deviceId: string) => void;
  onHarnessMessage?: (message: HarnessWireMessage) => void | Promise<void>;
  onInferenceMessage?: (request: InferenceWireRequest, senderDeviceId: string) => InferenceWireResponse | null | Promise<InferenceWireResponse | null>;
  /** File requests between enrolled devices. */
  files?: BrowserFilesHandlers;
}

/**
 * Assistant-owned projection of OpenRTC peer presence.
 *
 * Tool catalog, routing, execution, memory, and skills are intentionally absent:
 * Fabric owns those planes and is attached to Hermes through MCP.
 */
export class DesktopMeshHost {
  private readonly plane: ReturnType<typeof createAssistantBrowserOpenRtcControlPlane>;
  private harnessHostAvailable = false;
  private inferenceHostEnabled = false;
  private readonly meshRole: "host" | "client";
  private harnessAnnouncement: Promise<void> = Promise.resolve();
  private currentSnapshot: BrowserMeshSnapshot;
  private listeners = new Set<() => void>();
  private unsubscribeSnapshot?: () => void;
  private startPromise?: Promise<void>;
  private started = false;
  private lifecycleVersion = 0;
  voiceStream?: (deviceId: string, stream: { send: WritableStream<Uint8Array>; recv: ReadableStream<Uint8Array> }) => Promise<void>;
  private onConversationMessage?: DesktopMeshHostOptions["onConversationMessage"];
  private onHarnessMessage?: (message: HarnessWireMessage) => void | Promise<void>;
  private onInferenceMessage: (request: InferenceWireRequest, senderDeviceId: string) => InferenceWireResponse | null | Promise<InferenceWireResponse | null>;
  get deviceId(): string { return this.plane.deviceId; }
  readonly runtime: OpenRtcControlPlaneRuntime;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getSnapshot = (): BrowserMeshSnapshot => this.currentSnapshot;

  constructor(config: DesktopMeshConfig, _selectedModel: string, options: DesktopMeshHostOptions = {}) {
    this.runtime = config.runtime ?? "auto";
    this.meshRole = options.meshRole ?? "host";
    this.inferenceHostEnabled = options.inferenceHostEnabled ?? false;
    this.onConversationMessage = options.onConversationMessage;
    this.onHarnessMessage = options.onHarnessMessage;
    this.onInferenceMessage = options.onInferenceMessage ?? (async (request, sender) => {
      const response = await handleInferenceChannelMessage(request, sender);
      return response?.type === "inference.response" ? response : null;
    });
    this.plane = createAssistantBrowserOpenRtcControlPlane({
      ...config,
      ...(options.deviceStartupPolicy !== undefined ? { deviceStartupPolicy: options.deviceStartupPolicy } : {}),
      ...(options.approvedConversationPeerDeviceId !== undefined ? { approvedConversationPeerDeviceId: options.approvedConversationPeerDeviceId } : {}),
      approvedOpenRtcPeerDeviceId: options.approvedOpenRtcPeerDeviceId,
      assistantCapabilities: options.assistantCapabilities,
      deviceRole: options.meshRole ?? "host",
      // A pinned metadata-only host does not install an extra incoming transfer controller.
      enableToolResultImages: options.approvedConversationPeerDeviceId === undefined,
      enableMessageSpeech: options.approvedConversationPeerDeviceId === undefined,
      enableResultReports: options.approvedConversationPeerDeviceId === undefined,
      ...(options.files && options.approvedConversationPeerDeviceId === undefined ? { files: options.files } : {}),
      capabilities: this.advertisedCapabilities(),
      onVoiceStream: (deviceId, stream) => {
        if (!this.voiceStream) throw new Error("No active voice host");
        return this.voiceStream(deviceId, stream);
      },
      onConversationMessage: (message, openRtcSenderDeviceId) => {
        emitDesktopDeviceTrace({ traceKind: "conversation-received", conversationType: message.type, workspaceKind: message.type === "workspace" ? message.payload.payload.kind : undefined });
        return this.onConversationMessage?.(message, openRtcSenderDeviceId);
      },
      onRemoteActivity: options.onRemoteActivity,
      onHarnessMessage: (message) => this.onHarnessMessage?.(message),
      onInferenceMessage: (request, sender) => this.onInferenceMessage(request, sender),
      onTrace: (event) => {
        try { options.onControlPlaneTrace?.(event); } catch { /* observer is not a lifecycle owner */ }
        const remoteHosts = event.runtimeDevices?.filter(device => device.assistantDeviceId !== this.deviceId
          && device.assistantCapabilityIds.includes("assistant.conversation.v1"));
        emitDesktopDeviceTrace({
          traceKind: event.kind,
          peerDeviceId: event.peerDeviceId ?? undefined,
          errorCode: event.coordinationFailure?.code
            ?? ("error" in event && event.error ? "transport-error" : undefined),
          ...(event.coordinationFailure ? {
            stage: event.coordinationFailure.stage,
            httpStatus: event.coordinationFailure.httpStatus === undefined ? undefined : String(event.coordinationFailure.httpStatus),
            reason: event.coordinationFailure.reason,
            attempt: `${event.coordinationFailure.attempt}/${event.coordinationFailure.maxAttempts}`,
            terminal: String(event.coordinationFailure.terminal),
            at: new Date().toISOString(),
          } : {}),
          remoteHosts: remoteHosts ? String(remoteHosts.length) : undefined,
          connectableHosts: remoteHosts ? String(remoteHosts.filter(device => device.connectable === true).length) : undefined,
          readyHosts: remoteHosts ? String(remoteHosts.filter(device => device.projectedReady).length) : undefined,
          diagnosticTerms: "error" in event && event.error
            ? (event.error.toLowerCase().match(/[a-z]+/gu) ?? []).filter(word =>
              /^(ack|acknowledgement|admission|authority|authorized|channel|closed|connected|connection|controller|denied|device|epoch|expired|failed|file|found|harness|header|hermes|integrity|invalid|ipc|match|native|not|openrtc|peer|permission|plugin|profile|read|reader|ready|rejected|revoked|route|routable|running|send|sender|setup|stale|stream|target|tauri|timeout|transfer|unavailable|unknown|waiting|write|writer|wrong)$/.test(word)).slice(0, 24).join("-")
            : undefined,
        });
        if (isE2eEnabled()) {
          emitE2eEvent("control-plane-trace", { traceKind: event.kind, trace: event });
        }
      }
    });
    this.currentSnapshot = this.plane.getSnapshot();
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    const version = this.lifecycleVersion;
    const start = (async () => {
      await this.plane.start();
      if (version !== this.lifecycleVersion) return;
      this.unsubscribeSnapshot?.();
      this.unsubscribeSnapshot = this.plane.subscribe(() => this.applySnapshot(this.plane.getSnapshot()));
      this.applySnapshot(this.plane.getSnapshot());
      this.started = true;
    })();
    this.startPromise = start;
    try {
      await start;
    } catch (error) {
      const failure = ownerStartupFailure(error);
      emitDesktopDeviceTrace({
        traceKind: "mesh-startup-failed",
        errorCode: failure.code,
        httpStatus: failure.httpStatus === null ? undefined : String(failure.httpStatus),
        diagnosticTerms: startupDiagnosticTerms(error),
      });
      this.started = false;
      this.unsubscribeSnapshot?.();
      this.unsubscribeSnapshot = undefined;
      await this.plane.stop().catch(() => undefined);
      this.applySnapshot(this.plane.getSnapshot());
      throw error;
    } finally {
      if (this.startPromise === start) this.startPromise = undefined;
    }
  }

  /** Retry button only: OpenRTC re-arms its own coordination owner. */
  reconnect(): Promise<boolean> {
    return this.plane.reconnect();
  }

  async stop(): Promise<void> {
    this.lifecycleVersion += 1;
    await this.startPromise?.catch(() => undefined);
    this.started = false;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = undefined;
    await this.plane.stop();
    this.applySnapshot(this.plane.getSnapshot());
  }

  setModel(_model: string, _options: { llmReady?: boolean; hermesReady?: boolean } = {}): void {
    // Model and harness readiness are product UI state. Fabric provider leases,
    // not Assistant presence, advertise executable capability health.
  }

  /** Refresh the bounded host-capability projection OpenRTC already carries in presence metadata. */
  async setAssistantCapabilities(capabilities: AssistantDeviceCapabilities): Promise<void> {
    await this.plane.announce(undefined, capabilities);
  }

  setConversationHandler(
    handler: DesktopMeshHostOptions["onConversationMessage"],
  ): void {
    this.onConversationMessage = handler;
  }

  setHarnessHandler(
    handler: ((message: HarnessWireMessage) => void | Promise<void>) | undefined,
  ): void {
    this.onHarnessMessage = handler;
  }

  setInferenceHandler(
    handler: DesktopMeshHostOptions["onInferenceMessage"] | undefined,
  ): void {
    this.onInferenceMessage = handler ?? (async (request, sender) => {
      const response = await handleInferenceChannelMessage(request, sender);
      return response?.type === "inference.response" ? response : null;
    });
  }

  /**
   * Advertise the Hermes management host role only while this desktop can answer
   * it. Peers discover hosts from roster capability changes, so a host that is
   * still starting is not sent requests it would drop. Model readiness is not
   * announced; this changes only whether the role exists.
   */
  setInferenceHostAvailable(enabled: boolean): Promise<void> {
    if (this.inferenceHostEnabled === enabled) return this.harnessAnnouncement;
    this.inferenceHostEnabled = enabled;
    const capabilities = this.advertisedCapabilities();
    this.harnessAnnouncement = this.harnessAnnouncement
      .catch(() => undefined)
      .then(() => this.plane.announce(capabilities));
    return this.harnessAnnouncement;
  }

  setHarnessHostAvailable(available: boolean): Promise<void> {
    if (this.harnessHostAvailable === available) return this.harnessAnnouncement;
    this.harnessHostAvailable = available;
    const capabilities = this.advertisedCapabilities();
    this.harnessAnnouncement = this.harnessAnnouncement
      .catch(() => undefined)
      .then(() => this.plane.announce(capabilities));
    return this.harnessAnnouncement;
  }

  private advertisedCapabilities() {
    if (this.meshRole === "client") {
      return [createBrowserCapability({
        id: "assistant.desktop.presence",
        label: "Desktop companion presence",
        kind: "client",
        permissions: ["read"],
        source: "assistant-desktop",
      })];
    }
    return [
      createBrowserCapability({
        id: "assistant.conversation.v1",
        label: "Assistant conversation host",
        kind: "host",
        permissions: ["read", "write"],
        source: "assistant-desktop",
      }),
      ...(this.harnessHostAvailable ? [createBrowserCapability({
        id: "assistant.harness.v1",
        label: "Hermes harness management",
        kind: "host",
        permissions: ["read", "write"],
        source: "assistant-desktop",
      })] : []),
      ...(this.inferenceHostEnabled ? [createBrowserCapability({
        id: "assistant.inference.v1",
        label: "Enrolled inference hosting",
        kind: "host",
        permissions: ["read", "write"],
        source: "assistant-desktop",
      })] : []),
    ];
  }

  updateAuth(auth: AssistantOpenRtcAuth, principalId: string): Promise<void> {
    return this.plane.updateAuth(auth, principalId);
  }

  sendConversationDeviceEnrollmentResult(
    message: ConversationDeviceEnrollmentResult,
  ): Promise<void> {
    return this.plane.sendConversationDeviceEnrollmentResult(message);
  }

  sendConversationDeviceEnrollmentRequest(
    message: ConversationDeviceEnrollmentRequest,
  ): Promise<void> {
    return this.plane.sendConversationDeviceEnrollmentRequest(message);
  }

  /** One explicit OpenRTC connect to an approved peer; OpenRTC owns retry and recovery. */
  connectConversationDevice(targetDeviceId: string): Promise<void> {
    return this.plane.connectConversationDevice(targetDeviceId);
  }

  waitForConversationTarget(targetDeviceId: string, timeoutMs?: number): Promise<void> {
    return this.plane.waitForConversationTarget(targetDeviceId, timeoutMs);
  }

  sendConversationWorkspaceEnvelope(message: ConversationWorkspaceEnvelope): Promise<void> {
    return this.plane.sendConversationWorkspaceEnvelope(message);
  }

  sendMessageSpeech(targetDeviceId: string, binding: MessageSpeechBinding, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void> {
    return this.plane.sendMessageSpeech(targetDeviceId, binding, bytes, signal);
  }

  sendMarkdownReport(targetDeviceId: string, binding: ResultReportTransferBinding, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void> {
    return this.plane.sendMarkdownReport(targetDeviceId, binding, bytes, signal);
  }

  sendToolResultImage(targetDeviceId: string, binding: ResultImageTransferBinding, dataUrl: string, signal: AbortSignal): Promise<void> {
    return this.plane.sendToolResultImage(targetDeviceId, binding, dataUrl, signal);
  }

  sendAgentScreenFrame(targetDeviceId: string, frame: AgentScreenFrame): Promise<void> {
    return this.plane.sendAgentScreenFrame(targetDeviceId, frame);
  }

  requestInference(deviceId: string, request: InferenceWireRequest): Promise<InferenceWireResponse> {
    return this.plane.requestInference(deviceId, request);
  }

  readonly requestFiles: FilesLink["requestFiles"] = (deviceId, message, options) => this.plane.requestFiles(deviceId, message, options);
  readonly sendFile: FilesLink["sendFile"] = (peerId, header, source, signal) => this.plane.sendFile(peerId, header, source, signal);

  sendCallSpeechFrame(targetDeviceId: string, frame: CallSpeechFrame): Promise<void> {
    return this.plane.sendCallSpeechFrame(targetDeviceId, frame);
  }

  signalActivity(target: string): void {
    this.plane.signalActivity(target);
  }

  sendHarnessMessage(message: HarnessWireMessage): Promise<void> {
    return this.plane.sendHarnessMessage(message);
  }

  private applySnapshot(snapshot: BrowserMeshSnapshot): void {
    if (snapshot === this.currentSnapshot) return;
    this.currentSnapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

export function desktopMeshConfigFromEnv(
  auth: AssistantOpenRtcAuth,
  principalId: string,
): DesktopMeshConfig | null {
  const config = assistantBrowserOpenRtcConfigFromEnv({
    role: "desktop",
    deferDeviceId: true,
    auth,
    principalId,
    env: {
      VITE_OPENRTC_API_KEY: import.meta.env.VITE_OPENRTC_API_KEY,
      VITE_OPENRTC_RUNTIME: import.meta.env.VITE_OPENRTC_RUNTIME,
      VITE_OPENRTC_DEVICE_ID: import.meta.env.VITE_OPENRTC_DEVICE_ID,
      VITE_OPENRTC_DEVICE_NAME: import.meta.env.VITE_OPENRTC_DEVICE_NAME,
    },
  });
  return config ? { ...config, auth, principalId } : null;
}

export function createDesktopMeshHostFromEnv(
  selectedModel: string,
  options: DesktopMeshHostOptions = {},
  durableDeviceId?: string,
  auth?: AssistantOpenRtcAuth,
  principalId?: string,
  osComputerName?: string,
): DesktopMeshHost | null {
  const resolved = auth && principalId
    ? { auth, principalId }
    : testOnlyAuth();
  if (!resolved) return null;
  const config = desktopMeshConfigFromEnv(resolved.auth, resolved.principalId);
  return config
    ? new DesktopMeshHost({
        ...config,
        deviceId: durableDeviceId ?? config.deviceId,
        displayName: desktopDisplayName(config.displayName, osComputerName),
      }, selectedModel, options)
    : null;
}

/**
 * An explicit VITE_OPENRTC_DEVICE_NAME wins; otherwise the OS computer name
 * replaces the generic "Desktop" default. It is part of the config handed to
 * every control-plane start, so stale "Desktop" registrations are renamed on
 * the next connect.
 */
export function desktopDisplayName(configured: string, osComputerName: string | undefined): string {
  if (import.meta.env.VITE_OPENRTC_DEVICE_NAME) return configured;
  return osComputerName?.trim() || configured;
}

function testOnlyAuth(): { auth: AssistantOpenRtcAuth; principalId: string } | undefined {
  return import.meta.env.MODE === "test"
    ? {
        principalId: "assistant-test-user",
        auth: { getAssertion: async () => "assistant-test-assertion" },
      }
    : undefined;
}
