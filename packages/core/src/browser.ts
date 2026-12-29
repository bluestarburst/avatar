import { MESSAGE_SPEECH_CHANNEL_DESCRIPTOR, messageSpeechFromHeader, messageSpeechFile, messageSpeechMetadata, type MessageSpeechBinding } from "./conversation/messageSpeechTransfer.js";
import {
  type AuthProvider,
  type Client as OpenRTCRootClient,
  type CoordinationFailureObservation,
  type Devices,
  type MeshStatus,
  type Connection as OpenRtcConnection,
  type Channel as OpenRtcChannel,
  type Options,
} from "openrtc";
import {
  runtimeFromCapability,
  type CapabilityRuntime,
  type RuntimeDevice,
  type DeviceStatus,
  type IncomingStream,
} from "openrtc/runtime";
import { createTransfer, transferFromRuntime, type ReceiveSink } from "openrtc-file-transfer";
import { RESULT_IMAGE_CHANNEL_DESCRIPTOR, resultImageBindingFromHeader, resultImageFile,
  resultImageTransferMetadata, type ResultImageTransferBinding } from "./conversation/resultImageTransfer.js";
import { RESULT_REPORT_CHANNEL_DESCRIPTOR, resultReportBindingFromHeader, resultReportFile,
  resultReportTransferMetadata, type ResultReportTransferBinding } from "./conversation/resultReportTransfer.js";
import type {
  CapabilityRecord,
  DeviceRecord,
} from "./types.js";
import { FilesChannel, type FilesAnswerer } from "./files/channel.js";
import { FILE_BYTES_CHANNEL_DESCRIPTOR, FILES_CHANNEL_DESCRIPTOR, FILES_CHANNEL_ID, type SignedFileRequest } from "./files/protocol.js";
import { createFileTransfers, type FileTransferHeader, type TransferProgress } from "./files/transfer.js";
import {
  ASSISTANT_CONVERSATION_CHANNEL_DESCRIPTOR,
  ASSISTANT_CONVERSATION_CHANNEL_ID,
  ASSISTANT_CONVERSATION_DIAL_TIMEOUT_MS,
  assistantConversationChannelConnectOptions,
} from "./conversation/channel.js";
import {
  createConversationStreamDecoder,
  ASSISTANT_CONVERSATION_MAX_FRAME_BYTES,
  decodeConversationWireMessage,
  encodeConversationStreamFrame,
  encodeConversationWireMessage,
  type ConversationDeviceEnrollmentRequest,
  type ConversationDeviceEnrollmentResult,
  type ConversationWorkspaceEnvelope,
  type ConversationWireMessage,
} from "./conversation/protocol.js";
import {
  ASSISTANT_HARNESS_CHANNEL_DESCRIPTOR,
  ASSISTANT_HARNESS_CHANNEL_ID,
  assistantHarnessChannelConnectOptions,
} from "./harness-fleet/channel.js";
import {
  ASSISTANT_INFERENCE_CHANNEL_DESCRIPTOR,
  ASSISTANT_INFERENCE_CHANNEL_ID,
} from "./inference/channel.js";
import {
  ASSISTANT_INFERENCE_MAX_FRAME_BYTES,
  createInferenceStreamDecoder,
  decodeInferenceWireMessage,
  encodeInferenceStreamFrame,
  encodeInferenceWireMessage,
  type InferenceWireMessage,
  type InferenceWireRequest,
  type InferenceWireResponse,
} from "./inference/protocol.js";
import {
  createHarnessStreamDecoder,
  ASSISTANT_HARNESS_MAX_FRAME_BYTES,
  decodeHarnessWireMessage,
  encodeHarnessStreamFrame,
  encodeHarnessWireMessage,
  type HarnessWireMessage,
} from "./harness-fleet/protocol.js";
import {
  isRuntimeDeviceActive,
  isDeviceConnectable,
  isDeviceRoutable,
} from "./openrtc/runtimeCompat.js";
import { isNativeChannelFrame, nativeChannelFrames, nativeChannelNeedsFraming, NativeChannelFrameAssembler } from "./nativeChannelFrames.js";
import { type AgentScreenFrame } from "./conversation/agentScreen.js";
import { AgentScreenChannel, AGENT_SCREEN_CHANNEL_DESCRIPTOR } from "./conversation/agentScreenChannel.js";
import { CallSpeechChannel } from "./conversation/callSpeechChannel.js";
import { CALL_SPEECH_CHANNEL_DESCRIPTOR, type CallSpeechFrame } from "./conversation/callSpeech.js";
export * from "./conversation/agentScreen.js";
export * from "./conversation/channel.js";
export * from "./conversation/deviceIdentity.js";
export * from "./conversation/deviceEnrollment.js";
export * from "./conversation/deviceEnrollmentExchange.js";
export * from "./conversation/protocol.js";
export * from "./speech/localTts.js";
export * from "./speech/browserCallAudio.js";
export * from "./harness-fleet/index.js";
export * from "./inference/channel.js";
export * from "./inference/protocol.js";
export * from "./files/index.js";
export * from "./controllerSurface.js";
export {
  openRtcStartupFailureMessage,
  openRtcStartupRetryable,
  openRtcStartupRetryAfterMs,
  openRtcStartupRetryAllowedAtMs,
} from "./openrtc/startupFailure.js";

const ASSISTANT_DEVICE_STALE_AFTER_MS = 120_000;
const DEFAULT_CONVERSATION_DEVICE_STARTUP_POLICY = { autoConnect: "online" as const, maxPeers: 8 };

export type OpenRtcControlPlaneRuntime = "auto" | "browser" | "native";
export type OpenRtcClientFactory = (options: Options) => Promise<OpenRTCRootClient>;

/** Published SDK startup policy; OpenRTC remains the connection and retry owner. */
export interface ConversationDeviceStartupPolicy {
  autoConnect?: "none" | "online";
  maxPeers?: number;
  autoConnectExcludedDeviceIds?: string[];
}

export interface BrowserOpenRtcControlPlaneConfig {
  apiKey: string;
  principalId: string;
  auth: AuthProvider;
  deviceId: string;
  displayName: string;
  runtime?: OpenRtcControlPlaneRuntime;
  clientFactory?: OpenRtcClientFactory;
  capabilities?: CapabilityRecord[];
  assistantCapabilities?: import("./conversation/deviceState.js").AssistantDeviceCapabilities;
  deviceStartupPolicy?: ConversationDeviceStartupPolicy;
  /** Optional exact durable Assistant peer binding for a receiving-only surface. */
  approvedConversationPeerDeviceId?: string;
  /** OpenRTC roster ID bound to the approved signed product peer, when known. */
  approvedOpenRtcPeerDeviceId?: string;
  lookupEnrolledOpenRtcPeer?: (deviceId: string) => string | undefined;
  /** Initialize a fresh product identity before publishing profile metadata. */
  initializeDeviceId?: (openRtcDeviceId: string) => Promise<string>;
  deviceRole?: "host" | "client";
  onConversationMessage?: (message: ConversationWireMessage, openRtcSenderDeviceId?: string) => void | Promise<void>;
  onRemoteActivity?: (deviceId: string) => void;
  onHarnessMessage?: (message: HarnessWireMessage) => void | Promise<void>;
  onInferenceMessage?: (request: InferenceWireRequest, senderDeviceId: string) => InferenceWireResponse | null | Promise<InferenceWireResponse | null>;
  onAgentScreenFrame?: (frame: AgentScreenFrame, senderDeviceId: string) => void | Promise<void>;
  onVoiceStream?: (deviceId: string, stream: { send: WritableStream<Uint8Array>; recv: ReadableStream<Uint8Array> }) => Promise<void>;
  onCallSpeechFrame?: (frame: CallSpeechFrame, senderDeviceId: string) => void | Promise<void>;
  enableMessageSpeech?: boolean;
  createMessageSpeechSink?: (binding: MessageSpeechBinding, senderDeviceId: string) => Promise<ReceiveSink<void>>;
  enableResultReports?: boolean;
  createResultReportSink?: (binding: ResultReportTransferBinding, senderDeviceId: string) => Promise<ReceiveSink<void>>;
  enableToolResultImages?: boolean;
  createToolResultImageSink?: (binding: ResultImageTransferBinding, senderDeviceId: string) => Promise<ReceiveSink<void>>;
  /** File requests between enrolled devices, and the files themselves. */
  files?: BrowserFilesHandlers;
  onTrace?: (event: BrowserControlPlaneTraceEvent) => void;
}

export interface BrowserFilesHandlers {
  answer: FilesAnswerer;
  createSink(header: FileTransferHeader, senderDeviceId: string): Promise<ReceiveSink<void>>;
  progress(progress: TransferProgress): void;
}

export interface BrowserOpenRtcEnvConfigOptions {
  env: Record<string, string | undefined>;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  deviceIdStorageKey: string;
  deviceIdPrefix: string;
  defaultDisplayName: string;
  deferDeviceId?: boolean;
}

export type AssistantBrowserDeviceRole = "desktop" | "mobile";

export interface AssistantBrowserOpenRtcConfigOptions {
  role: AssistantBrowserDeviceRole;
  principalId: string;
  auth: AuthProvider;
  env: Record<string, string | undefined>;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  deferDeviceId?: boolean;
}

export type AssistantBrowserOpenRtcResolvedConfig = Pick<
  BrowserOpenRtcControlPlaneConfig,
  "apiKey" | "deviceId" | "displayName" | "runtime"
>;

export interface AssistantBrowserOpenRtcControlPlaneConfig
  extends AssistantBrowserOpenRtcResolvedConfig,
    Pick<BrowserOpenRtcControlPlaneConfig, "principalId" | "auth" | "clientFactory" | "capabilities" | "assistantCapabilities" | "deviceStartupPolicy" | "approvedConversationPeerDeviceId" | "approvedOpenRtcPeerDeviceId" | "lookupEnrolledOpenRtcPeer" | "initializeDeviceId" | "deviceRole" | "onConversationMessage" | "onRemoteActivity" | "onHarnessMessage" | "onInferenceMessage" | "onAgentScreenFrame" | "onVoiceStream" | "onCallSpeechFrame" | "enableToolResultImages" | "createToolResultImageSink" | "enableResultReports" | "createResultReportSink" | "enableMessageSpeech" | "createMessageSpeechSink" | "files" | "onTrace"> {}

export interface AssistantBrowserOpenRtcControlPlaneOptions
  extends AssistantBrowserOpenRtcConfigOptions,
    Pick<BrowserOpenRtcControlPlaneConfig, "clientFactory" | "capabilities" | "assistantCapabilities" | "deviceStartupPolicy" | "approvedConversationPeerDeviceId" | "approvedOpenRtcPeerDeviceId" | "lookupEnrolledOpenRtcPeer" | "initializeDeviceId" | "deviceRole" | "onConversationMessage" | "onRemoteActivity" | "onHarnessMessage" | "onInferenceMessage" | "onAgentScreenFrame" | "onVoiceStream" | "onCallSpeechFrame" | "enableToolResultImages" | "createToolResultImageSink" | "enableResultReports" | "createResultReportSink" | "enableMessageSpeech" | "createMessageSpeechSink" | "files" | "onTrace"> {}

export interface BrowserAccountDevice {
  deviceId: string;
  openRtcDeviceId: string;
  displayName: string;
  platform: DeviceRecord["platform"];
  online: boolean;
}

export interface BrowserMeshSnapshot {
  localDevice: DeviceRecord;
  connectedDevices: DeviceRecord[];
  llmDevices: DeviceRecord[];
  conversationHosts?: DeviceRecord[];
  /**
   * Dialable presence peers advertising the conversation channel.
   * On native, this can populate before OpenRTC settles a public capability
   * Connection; use for enrollment pickers. Sends still wait for
   * conversationHosts / waitForConversationTarget.
   */
  conversationHostCandidates?: DeviceRecord[];
  /** Advances when OpenRTC projects a new settled public connection. */
  applicationRouteRevision?: number;
  /**
   * Every device in the account's OpenRTC roster, online or not. Undefined
   * until OpenRTC has delivered a roster, so callers never treat an empty
   * startup roster as proof that a device left the account.
   */
  knownDeviceIds?: string[];
  /** Display inventory projected from the same OpenRTC roster, including offline devices. */
  accountDevices?: BrowserAccountDevice[];
  /** OpenRTC's own coordination state for the owned-device mesh. Status only. */
  meshStatus?: MeshStatus;
}

export type BrowserControlPlaneTraceEvent = {
  kind:
    | "message-speech-transfer-received"
    | "message-speech-transfer-rejected"
    | "message-speech-transfer-acknowledged"
    | "message-speech-transfer-send-failed"
    | "conversation-stream-accepted"
    | "conversation-stream-closed"
    | "conversation-send"
    | "conversation-dial-started"
    | "conversation-dial-ready"
    | "conversation-dial-failed"
    | "conversation-receive"
    | "conversation-frame-rejected"
    | "conversation-handler-rejected"
    | "files-rejected"
    | "harness-stream-accepted"
    | "harness-stream-closed"
    | "harness-dial-failed"
    | "harness-send"
    | "harness-receive"
    | "harness-frame-rejected"
    | "harness-handler-rejected"
    | "inference-stream-accepted"
    | "inference-stream-closed"
    | "inference-receive"
    | "inference-frame-rejected"
    | "inference-handler-rejected"
    | "agent-screen-frame-rejected"
    | "agent-screen-frame-acknowledged"
    | "agent-screen-frame-received"
    | "call-speech-frame-rejected"
    | "call-speech-frame-acknowledged"
    | "call-speech-frame-received"
    | "result-image-transfer-received"
    | "result-image-transfer-acknowledged"
    | "result-image-transfer-rejected"
    | "result-report-transfer-received"
    | "result-report-transfer-acknowledged"
    | "result-report-transfer-rejected"
    | "runtime-client-created"
    | "auth-assertion-requested"
    | "auth-assertion-ready"
    | "runtime-capability-starting"
    | "runtime-capability-started"
    | "native-public-connection"
    | "native-public-connection-resolved"
    | "native-public-connection-unresolved"
    | "native-public-connection-closed"
    | "runtime-device-snapshot"
    | "coordination-failure";
  deviceId: string;
  /** One failed OpenRTC coordination attempt. Diagnostic only; OpenRTC owns retry. */
  coordinationFailure?: Omit<CoordinationFailureObservation, "avenue">;
  peerDeviceId?: string | null;
  conversationType?: ConversationWireMessage["type"];
  harnessType?: HarnessWireMessage["type"];
  error?: string;
  runtimeDevices?: Array<{
    deviceId: string;
    assistantDeviceId: string | null;
    assistantCapabilityIds: string[];
    online: boolean | null;
    presenceStatus: string | null;
    presenceUpdatedAt: number | null;
    presenceExpiresAt: number | null;
    connectable: boolean | null;
    connectionStatus: string | null;
    peerId: string | null;
    settledReady: boolean | null;
    readinessState: string | null;
    projectedActive: boolean;
    projectedReady: boolean;
  }>;
};

type ConversationLink = {
  deviceId: string;
  routeKey: string | null;
  generation: number;
  alive: boolean;
  send(message: ConversationWireMessage): Promise<void>;
  close(): Promise<void>;
};

type HarnessLink = {
  deviceId: string;
  routeKey: string | null;
  generation: number;
  alive: boolean;
  send(message: HarnessWireMessage): Promise<void>;
  close(): Promise<void>;
};

type RuntimeDeviceRoute = {
  runtimeDeviceId: string;
  record: RuntimeDevice | DeviceStatus;
};

type BrowserControlPlaneStartStage =
  | "runtime-construction"
  | "capability-activation"
  | "device-watch";

class BrowserControlPlaneStartError extends Error {
  readonly code: `openrtc-start-${BrowserControlPlaneStartStage}`;
  readonly cause: unknown;

  constructor(stage: BrowserControlPlaneStartStage, cause: unknown) {
    super(`OpenRTC control plane start failed during ${stage}.`);
    this.name = "BrowserControlPlaneStartError";
    this.code = `openrtc-start-${stage}`;
    this.cause = cause;
  }
}

function runtimeRouteKey(route: RuntimeDeviceRoute): string {
  return `${route.runtimeDeviceId}\u0000${route.record.ticket ?? ""}`;
}

export class BrowserOpenRtcControlPlane {
  private rootClient: OpenRTCRootClient | null = null;
  private deviceHandle: Devices | null = null;
  private nativeConversationChannel: OpenRtcChannel<unknown> | null = null;
  private agentScreenChannel: AgentScreenChannel | null = null;
  private agentScreenUnsubscribe: (() => void) | null = null;
  private callSpeechChannel: CallSpeechChannel | null = null;
  private callSpeechUnsubscribe: (() => void) | null = null;
  private messageSpeechTransfers: ReturnType<typeof createTransfer<void>> | null = null;
  private resultReportTransfers: ReturnType<typeof createTransfer<void>> | null = null;
  private resultImageTransfers: ReturnType<typeof createTransfer<void>> | null = null;
  private filesChannel: FilesChannel | null = null;
  private filesUnsubscribe: (() => void) | null = null;
  private fileTransfers: ReturnType<typeof createFileTransfers> | null = null;
  private resultTransferIncomingUnsubscribes: Array<() => void> = [];
  private activityChannel: OpenRtcChannel<unknown> | null = null;
  private stopActivity?: () => void;
  private readonly activitySent = new Map<string, number>();
  private nativeHarnessChannel: OpenRtcChannel<unknown> | null = null;
  private nativeInferenceChannel: OpenRtcChannel<unknown> | null = null;
  private inferenceIncomingUnsubscribe: (() => void) | null = null;
  private nativeConversationFrames = new NativeChannelFrameAssembler(ASSISTANT_CONVERSATION_MAX_FRAME_BYTES);
  private nativeHarnessFrames = new NativeChannelFrameAssembler(ASSISTANT_HARNESS_MAX_FRAME_BYTES);
  private nativeInferenceFrames = new NativeChannelFrameAssembler(ASSISTANT_INFERENCE_MAX_FRAME_BYTES);
  private screenConnections = new Map<string, OpenRtcConnection>();
  private publicConnectionRuntimeDeviceIds = new Map<string, string>();
  private resolvingPublicConnections = new Set<string>();
  private applicationRouteRevision = 0;
  private nativeConnectionUnsubscribe: (() => void) | null = null;
  private client: CapabilityRuntime | null = null;
  private started = false;
  private startPromise: Promise<void> | null = null;
  private lifecycleVersion = 0;
  private routeWaiters = new Set<() => void>();
  private localDevice: DeviceRecord;
  private openRtcDeviceId?: string;
  private roster = new Map<string, RuntimeDevice | DeviceStatus>();
  private knownDeviceIds: Set<string> | undefined;
  private accountDevices: BrowserAccountDevice[] | undefined;
  private meshStatus: MeshStatus | undefined;
  private meshStatusUnsubscribe: (() => void) | null = null;
  private announcedDevices = new Map<string, DeviceRecord>();
  private conversationLinks = new Map<string, ConversationLink>();
  private conversationDialing = new Map<string, Promise<ConversationLink>>();
  private nextConversationLinkGeneration = 1;
  private harnessLinks = new Map<string, HarnessLink>();
  private harnessDialing = new Map<string, Promise<HarnessLink>>();
  private nextHarnessLinkGeneration = 1;
  private listeners = new Set<(snapshot: BrowserMeshSnapshot) => void>();
  private storeListeners = new Set<() => void>();
  private voiceUnsubscribe?: () => void;
  private conversationIncomingUnsubscribe: (() => void) | null = null;
  private harnessIncomingUnsubscribe: (() => void) | null = null;
  private devicesUnsubscribe: (() => void) | null = null;
  private lastSnapshotKey: string | null = null;
  private currentSnapshot: BrowserMeshSnapshot;
  private staleSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly authRelay: AuthProvider;

  constructor(private readonly config: BrowserOpenRtcControlPlaneConfig) {
    if (config.approvedConversationPeerDeviceId !== undefined && !config.approvedConversationPeerDeviceId.trim()) {
      throw new Error("Approved conversation peer identity is required.");
    }
    if (config.approvedOpenRtcPeerDeviceId !== undefined
      && (!config.approvedOpenRtcPeerDeviceId.trim() || !config.approvedConversationPeerDeviceId)) {
      throw new Error("An OpenRTC peer pin requires an approved conversation peer.");
    }
    const policy = config.deviceStartupPolicy;
    if (policy?.autoConnect !== undefined && policy.autoConnect !== "none" && policy.autoConnect !== "online") {
      throw new Error("Conversation device startup policy is invalid.");
    }
    if (policy?.maxPeers !== undefined && (!Number.isSafeInteger(policy.maxPeers) || policy.maxPeers < 1)) {
      throw new Error("Conversation device peer limit is invalid.");
    }
    if (policy?.autoConnectExcludedDeviceIds?.some(id => typeof id !== "string" || !id.trim())) {
      throw new Error("Conversation device exclusion identity is invalid.");
    }
    // Snapshot the reviewed peer/startup boundary; caller-owned objects cannot loosen it later.
    this.config = {
      ...config,
      deviceStartupPolicy: policy ? {
        ...policy,
        autoConnectExcludedDeviceIds: policy.autoConnectExcludedDeviceIds
          ? [...policy.autoConnectExcludedDeviceIds] : undefined,
      } : undefined,
    };
    this.authRelay = {
      ...(config.auth.providerId ? { providerId: config.auth.providerId } : {}),
      ...(config.auth.getSessionKey
        ? { getSessionKey: () => this.config.auth.getSessionKey?.() ?? Promise.resolve(null) }
        : {}),
      // Times this app's assertion mint inside OpenRTC's start; diagnostic only.
      getAssertion: async (input) => {
        this.trace({ kind: "auth-assertion-requested" });
        try {
          return await this.config.auth.getAssertion(input);
        } finally {
          this.trace({ kind: "auth-assertion-ready" });
        }
      },
      ...(config.auth.subscribe
        ? { subscribe: (listener) => this.config.auth.subscribe?.(listener) ?? (() => undefined) }
        : {}),
    };
    this.localDevice = createBrowserDeviceRecord(config);
    this.announcedDevices.set(config.deviceId, this.localDevice);
    this.currentSnapshot = this.computeSnapshot();
    this.lastSnapshotKey = browserMeshSnapshotKey(this.currentSnapshot);
    this.scheduleStaleSnapshotExpiry(this.currentSnapshot);
  }

  get deviceId(): string {
    return this.config.deviceId;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.storeListeners.add(listener);
    return () => {
      this.storeListeners.delete(listener);
    };
  };

  readonly getSnapshot = (): BrowserMeshSnapshot => this.currentSnapshot;

  snapshot(): BrowserMeshSnapshot {
    return this.computeSnapshot();
  }

  private computeSnapshot(): BrowserMeshSnapshot {
    this.pruneStaleAnnouncements();
    const now = Date.now();
    const devices = new Map<string, DeviceRecord>();
    const candidateDevices = new Map<string, DeviceRecord>();
    const announcementReadyRuntimeDeviceIds = new Set<string>();
    const dialableProjectedDeviceIds = new Set<string>();
    for (const device of this.roster.values()) {
      if (isAssistantRuntimeDeviceActive(device, now) && device.deviceId && device.deviceId !== this.openRtcDeviceId && device.deviceId !== this.config.deviceId) {
        const projectedDevice = deviceRecordFromRuntimeDevice(device);
        // Native OpenRTC owns the durable runtime device id while Assistant's
        // metadata carries the product device id. Exclude self after that
        // projection too, otherwise the local native record appears as a
        // remote conversation host.
        if (projectedDevice.deviceId === this.config.deviceId) {
          continue;
        }
        if (isDeviceConnectable(device) || (hasRuntimeRouteStatus(device) && isDeviceRoutable(device))) {
          dialableProjectedDeviceIds.add(projectedDevice.deviceId);
          if (hasCapability(projectedDevice, ASSISTANT_CONVERSATION_CHANNEL_ID)) {
            candidateDevices.set(projectedDevice.deviceId, projectedDevice);
          }
        }
        const applicationReady = this.isApplicationDeviceRoutable(device, now);
        if (applicationReady) {
          announcementReadyRuntimeDeviceIds.add(projectedDevice.deviceId);
        }
        // Presence means OpenRTC knows the device. Assistant's "connected"
        // projection must wait for OpenRTC's settled application route.
        if (applicationReady) {
          devices.set(projectedDevice.deviceId, projectedDevice);
        }
      }
    }
    for (const device of this.announcedDevices.values()) {
      if (
        device.deviceId
        && device.deviceId !== this.config.deviceId
        && isFreshDeviceRecord(device, now)
      ) {
        if (
          announcementReadyRuntimeDeviceIds.has(device.deviceId)
          || this.conversationLinks.get(device.deviceId)?.alive === true
        ) {
          devices.set(device.deviceId, device);
        }
        if (
          hasCapability(device, ASSISTANT_CONVERSATION_CHANNEL_ID)
          && (
            dialableProjectedDeviceIds.has(device.deviceId)
            || this.conversationLinks.get(device.deviceId)?.alive === true
          )
        ) {
          candidateDevices.set(device.deviceId, device);
        }
      }
    }
    const connectedDevices = [...devices.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    const conversationHostCandidates = [...candidateDevices.values()]
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    return {
      localDevice: this.localDevice,
      connectedDevices,
      llmDevices: connectedDevices.filter((device) => hasCapability(device, ASSISTANT_CONVERSATION_CHANNEL_ID)),
      conversationHosts: connectedDevices.filter((device) => hasCapability(device, ASSISTANT_CONVERSATION_CHANNEL_ID)),
      conversationHostCandidates,
      applicationRouteRevision: this.applicationRouteRevision,
      ...(this.knownDeviceIds ? { knownDeviceIds: [...this.knownDeviceIds].sort() } : {}),
      ...(this.accountDevices ? { accountDevices: this.accountDevices } : {}),
      ...(this.meshStatus ? { meshStatus: this.meshStatus } : {}),
    };
  }

  onSnapshot(listener: (snapshot: BrowserMeshSnapshot) => void): () => void {
    this.listeners.add(listener);
    const snapshot = this.computeSnapshot();
    this.currentSnapshot = snapshot;
    this.lastSnapshotKey = browserMeshSnapshotKey(snapshot);
    listener(snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    const start = this.startInternal();
    this.startPromise = start;
    try {
      await start;
    } finally {
      if (this.startPromise === start) {
        this.startPromise = null;
      }
    }
  }

  private async startInternal(): Promise<void> {
    const options: Options = {
      ...assistantUserScopedOpenRtcOptions(this.config),
      onCoordinationFailure: ({ avenue: _avenue, ...failure }) => this.trace({ kind: "coordination-failure", coordinationFailure: failure }),
    };
    const rootClient = await createControlPlaneClient(options, this.config.runtime, this.config.clientFactory);
    this.rootClient = rootClient;
    let startStage: BrowserControlPlaneStartStage = "runtime-construction";
    try {
      this.trace({ kind: "runtime-client-created" });
      rootClient.channels.register(ASSISTANT_CONVERSATION_CHANNEL_DESCRIPTOR);
      if (this.config.onVoiceStream) rootClient.channels.register({
        ...ASSISTANT_CONVERSATION_CHANNEL_DESCRIPTOR, id: "assistant_voice_v1",
        description: "Ephemeral duplex audio for a signed Avatar call",
      });
      rootClient.channels.register(ASSISTANT_HARNESS_CHANNEL_DESCRIPTOR);
      rootClient.channels.register(ASSISTANT_INFERENCE_CHANNEL_DESCRIPTOR);
      rootClient.channels.register(AGENT_SCREEN_CHANNEL_DESCRIPTOR);
      if (this.config.enableToolResultImages) rootClient.channels.register(RESULT_IMAGE_CHANNEL_DESCRIPTOR);
      if (this.config.enableResultReports) rootClient.channels.register(RESULT_REPORT_CHANNEL_DESCRIPTOR);
      if (this.config.files) {
        rootClient.channels.register(FILES_CHANNEL_DESCRIPTOR);
        rootClient.channels.register(FILE_BYTES_CHANNEL_DESCRIPTOR);
      }
      if (this.config.enableMessageSpeech) {
        rootClient.channels.register(MESSAGE_SPEECH_CHANNEL_DESCRIPTOR);
        rootClient.channels.register(CALL_SPEECH_CHANNEL_DESCRIPTOR);
      }
      // The SDK resolves the installation ID offline, before roster publication.
      // Older injected test adapters can supply a product ID without localId().
      const openRtcDeviceId = await rootClient.devices.localId?.();
      this.openRtcDeviceId = openRtcDeviceId;
      if (!this.config.deviceId || this.config.initializeDeviceId) {
        if (!openRtcDeviceId) throw new Error("OpenRTC installation identity is unavailable.");
        const previous = this.config.deviceId;
        this.config.deviceId = await this.config.initializeDeviceId?.(openRtcDeviceId) ?? openRtcDeviceId;
        this.announcedDevices.delete(previous);
        this.localDevice = createBrowserDeviceRecord(this.config);
        this.announcedDevices.set(this.config.deviceId, this.localDevice);
      }
      startStage = "capability-activation";
      this.trace({ kind: "runtime-capability-starting" });
      const deviceHandle = await rootClient.devices.start({
        auth: this.authRelay,
        autoConnect: this.config.deviceStartupPolicy?.autoConnect ?? DEFAULT_CONVERSATION_DEVICE_STARTUP_POLICY.autoConnect,
        ...(this.config.deviceStartupPolicy?.autoConnectExcludedDeviceIds ? { autoConnectExcludedDeviceIds: [...this.config.deviceStartupPolicy.autoConnectExcludedDeviceIds] } : {}),
        profile: {
          name: this.config.displayName,
          metadata: JSON.stringify({
            role: this.config.deviceRole,
            assistantDevice: this.localDevice,
          }),
        },
        maxPeers: this.config.deviceStartupPolicy?.maxPeers ?? DEFAULT_CONVERSATION_DEVICE_STARTUP_POLICY.maxPeers,
      });
      this.deviceHandle = deviceHandle;
      this.meshStatusUnsubscribe = deviceHandle.watchMesh((status) => {
        this.meshStatus = status;
        this.notify();
      });
      const client = runtimeFromCapability(deviceHandle);
      this.client = client;
      this.trace({ kind: "runtime-capability-started" });
      this.nativeConnectionUnsubscribe = deviceHandle.onConnection((connection) => {
        if (this.screenConnections.get(connection.peerId) !== connection) {
          this.publicConnectionRuntimeDeviceIds.delete(connection.peerId);
          this.resolvingPublicConnections.delete(connection.peerId);
        }
        this.screenConnections.set(connection.peerId, connection);
        this.trace({ kind: "native-public-connection", peerDeviceId: connection.peerId });
        this.resolvePublicConnection(connection);
        this.publishRouteChange();
        this.notify();
        connection.onClose(() => {
          if (this.screenConnections.get(connection.peerId) === connection) {
            this.screenConnections.delete(connection.peerId);
            this.publicConnectionRuntimeDeviceIds.delete(connection.peerId);
            this.trace({ kind: "native-public-connection-closed", peerDeviceId: connection.peerId });
            this.publishRouteChange();
            this.notify();
          }
        });
      });
      const screenChannel = deviceHandle.channel<unknown>("assistant_screen");
      const screenGeneration = this.lifecycleVersion;
      const screen = new AgentScreenChannel(
        (peerId, value) => screenChannel.sendTo(peerId, value),
        async (peerId, frame) => {
          const sender = await this.nativeSenderForPeer(peerId);
          if (screenGeneration !== this.lifecycleVersion) throw new Error("Screen channel generation retired.");
          await this.config.onAgentScreenFrame?.(frame, sender);
          this.trace({ kind: "agent-screen-frame-received", peerDeviceId: sender });
        },
      );
      this.agentScreenChannel = screen;
      const resultChannels = [
        { enabled: this.config.enableMessageSpeech, channel: MESSAGE_SPEECH_CHANNEL_DESCRIPTOR, maxBytes: 8 * 1024 * 1024,
          createSink: (header: Parameters<typeof messageSpeechFromHeader>[0], sender: string) => {
            if (!this.config.createMessageSpeechSink) throw new Error("Speech receiver is unavailable.");
            return this.config.createMessageSpeechSink(messageSpeechFromHeader(header), sender);
          } },
        { enabled: this.config.enableToolResultImages, channel: RESULT_IMAGE_CHANNEL_DESCRIPTOR, maxBytes: 8 * 1024 * 1024,
          createSink: (header: Parameters<typeof resultImageBindingFromHeader>[0], sender: string) => {
            if (!this.config.createToolResultImageSink) throw new Error("Saved image receiver is unavailable.");
            return this.config.createToolResultImageSink(resultImageBindingFromHeader(header), sender);
          } },
        { enabled: this.config.enableResultReports, channel: RESULT_REPORT_CHANNEL_DESCRIPTOR, maxBytes: 1024 * 1024,
          createSink: (header: Parameters<typeof resultReportBindingFromHeader>[0], sender: string) => {
            if (!this.config.createResultReportSink) throw new Error("Report receiver is unavailable.");
            return this.config.createResultReportSink(resultReportBindingFromHeader(header), sender);
          } },
      ];
      for (const result of resultChannels) if (result.enabled) {
        const generation = this.lifecycleVersion;
        const files = createTransfer<void>(transferFromRuntime(client), {
          routing: result.channel.id === MESSAGE_SPEECH_CHANNEL_DESCRIPTOR.id ? "stream" : "segmented-stream",
          channel: result.channel, maxFileBytes: result.maxBytes, chunkBytes: 32 * 1024,
          ackTimeoutMs: 10_000, maxRecoveryAttempts: 1,
          createReceiveSink: async (header, peerId) => {
            const sender = await this.nativeSenderForPeer(peerId);
            if (generation !== this.lifecycleVersion) throw new Error("Saved result receiver is unavailable.");
            const sink = await result.createSink(header, sender);
            const current = () => {
              if (generation !== this.lifecycleVersion) throw new Error("Saved result receiver was retired.");
            };
            try { current(); } catch (error) { await sink.abort(error); throw error; }
            return { resumeOffset: 0,
              write: async (bytes) => { current(); await sink.write(bytes); current(); },
              close: async () => { current(); await sink.close(); current(); },
              abort: (error) => sink.abort(error),
              verifySha256: async (hash) => { current(); const verified = Boolean(await sink.verifySha256?.(hash)); current(); return verified; },
            };
          },
        });
        this.resultTransferIncomingUnsubscribes.push(files.onIncoming({
          onFile: ({ remoteNodeId }) => this.trace({ kind: result.channel.id === MESSAGE_SPEECH_CHANNEL_DESCRIPTOR.id ? "message-speech-transfer-received" : result.channel.id === RESULT_IMAGE_CHANNEL_DESCRIPTOR.id ? "result-image-transfer-received" : "result-report-transfer-received", peerDeviceId: remoteNodeId }),
          onError: (error) => this.trace({ kind: result.channel.id === MESSAGE_SPEECH_CHANNEL_DESCRIPTOR.id ? "message-speech-transfer-rejected" : result.channel.id === RESULT_IMAGE_CHANNEL_DESCRIPTOR.id ? "result-image-transfer-rejected" : "result-report-transfer-rejected", error: asErrorMessage(error) }),
        }));
        if (result.channel.id === RESULT_IMAGE_CHANNEL_DESCRIPTOR.id) this.resultImageTransfers = files;
        else if (result.channel.id === MESSAGE_SPEECH_CHANNEL_DESCRIPTOR.id) this.messageSpeechTransfers = files;
        else this.resultReportTransfers = files;
      }
      const { files } = this.config;
      if (files && typeof deviceHandle.channel === "function") {
        const channel = deviceHandle.channel<unknown>(FILES_CHANNEL_ID);
        const deviceFor = (peerId: string) => this.nativeSenderForPeer(peerId);
        const rejected = (error: unknown, peerDeviceId?: string) => this.trace({ kind: "files-rejected", peerDeviceId, error: asErrorMessage(error) });
        const requests = this.filesChannel = new FilesChannel({ sendTo: (peerId, message) => channel.sendTo(peerId, message), deviceFor,
          peerFor: (deviceId) => this.nativePeerIdForAssistantDevice(deviceId) }, files.answer);
        this.filesUnsubscribe = channel.onMessage(({ peerId, message }) => { void requests.accept(peerId, message).catch((error) => rejected(error, peerId)); });
        this.fileTransfers = createFileTransfers(transferFromRuntime(client), { deviceFor, createSink: files.createSink, onProgress: files.progress, onError: rejected });
      }
      this.agentScreenUnsubscribe = screenChannel.onMessage(({ peerId, message }) => {
        const admission = this.config.approvedConversationPeerDeviceId === undefined
          ? Promise.resolve() : this.nativeSenderForPeer(peerId);
        void admission.then(() => screen.accept(peerId, message)).catch((error: unknown) => {
          this.trace({ kind: "agent-screen-frame-rejected", peerDeviceId: peerId, error: asErrorMessage(error) });
        });
      });
      if (this.config.enableMessageSpeech && typeof deviceHandle.channel === "function") {
        const speechChannel = deviceHandle.channel<unknown>(CALL_SPEECH_CHANNEL_DESCRIPTOR.id);
        const speechGeneration = this.lifecycleVersion;
        const speech = new CallSpeechChannel(
          (peerId, value) => speechChannel.sendTo(peerId, value),
          async (peerId, frame) => {
            const sender = await this.nativeSenderForPeer(peerId);
            if (speechGeneration !== this.lifecycleVersion) throw new Error("Call speech channel generation retired.");
            await this.config.onCallSpeechFrame?.(frame, sender);
            this.trace({ kind: "call-speech-frame-received", peerDeviceId: sender });
          },
        );
        this.callSpeechChannel = speech;
        this.callSpeechUnsubscribe = speechChannel.onMessage(({ peerId, message }) => {
          const admission = this.config.approvedConversationPeerDeviceId === undefined
            ? Promise.resolve() : this.nativeSenderForPeer(peerId);
          void admission.then(() => speech.accept(peerId, message)).catch((error: unknown) => {
            this.trace({ kind: "call-speech-frame-rejected", peerDeviceId: peerId, error: asErrorMessage(error) });
          });
        });
      }
      const voice = this.config.onVoiceStream;
      if (voice) this.voiceUnsubscribe = client.channels.onIncomingChannel("assistant_voice_v1", incoming => {
        if (incoming.type !== "bi") return undefined;
        void this.nativeSenderForPeer(incoming.remoteNodeId).then(async sender => {
          if (client !== this.client) throw new Error("Retired call stream");
          await voice(sender, incoming.stream as Parameters<typeof voice>[1]);
        }).catch(() => closeIncomingStream(incoming));
        return true;
      });
      // Use the same protected SDK message channels on web and native.
      // Mixing web bi-stream framing with native message channels loses replies.
      if (typeof deviceHandle.channel === "function") {
        this.nativeConversationChannel = deviceHandle.channel<unknown>("assistant_conversation");
        this.conversationIncomingUnsubscribe = this.nativeConversationChannel.onMessage(({ peerId, message }) => {
          this.trace({ kind: "conversation-stream-accepted", peerDeviceId: peerId });
          void this.receiveNativeConversationMessage(peerId, message).catch((error) => {
            this.trace({ kind: "conversation-handler-rejected", peerDeviceId: peerId, error: asErrorMessage(error) });
          });
        });
        const activity = this.activityChannel = deviceHandle.channel<unknown>("assistant_activity");
        this.stopActivity = activity.onMessage(({ peerId, message }) => {
          if (!this.config.onRemoteActivity || !isFreshActivity(message, this.config.deviceId)) return;
          void this.resolveNativeSender(peerId).then(({ senderDeviceId, openRtcDeviceId }) => {
            if (activity === this.activityChannel && openRtcDeviceId && senderDeviceId !== this.deviceId) {
              this.config.onRemoteActivity?.(senderDeviceId);
            }
          }).catch(() => {});
        });
        this.nativeHarnessChannel = deviceHandle.channel<unknown>("assistant_harness");
        this.harnessIncomingUnsubscribe = this.nativeHarnessChannel.onMessage(({ peerId, message }) => {
          this.trace({ kind: "harness-stream-accepted", peerDeviceId: peerId });
          void this.receiveNativeHarnessMessage(peerId, message).catch((error) => {
            this.trace({ kind: "harness-handler-rejected", peerDeviceId: peerId, error: asErrorMessage(error) });
          });
        });
        this.nativeInferenceChannel = deviceHandle.channel<unknown>("assistant_inference");
        this.inferenceIncomingUnsubscribe = this.nativeInferenceChannel.onMessage(({ peerId, message }) => {
          this.trace({ kind: "inference-stream-accepted", peerDeviceId: peerId });
          void this.receiveNativeInferenceMessage(peerId, message).catch((error) => {
            this.trace({ kind: "inference-handler-rejected", peerDeviceId: peerId, error: asErrorMessage(error) });
          });
        });
      } else {
      this.conversationIncomingUnsubscribe = client.channels.onIncomingChannel(
        ASSISTANT_CONVERSATION_CHANNEL_ID,
        (incoming) => {
          if (incoming.type !== "bi") return undefined;
          this.trace({
            kind: "conversation-stream-accepted",
            peerDeviceId: incoming.remoteNodeId,
          });
          void this.acceptIncomingConversationLink(incoming, client).catch((error) => {
            this.trace({
              kind: "conversation-stream-closed",
              peerDeviceId: incoming.remoteNodeId,
              error: asErrorMessage(error),
            });
          });
          return true;
        },
      );
      this.harnessIncomingUnsubscribe = client.channels.onIncomingChannel(
        ASSISTANT_HARNESS_CHANNEL_ID,
        (incoming) => {
          if (incoming.type !== "bi") return undefined;
          this.trace({ kind: "harness-stream-accepted", peerDeviceId: incoming.remoteNodeId });
          void this.acceptIncomingHarnessLink(incoming, client).catch((error) => {
            this.trace({ kind: "harness-stream-closed", peerDeviceId: incoming.remoteNodeId, error: asErrorMessage(error) });
          });
          return true;
        },
      );
      this.inferenceIncomingUnsubscribe = client.channels.onIncomingChannel(
        ASSISTANT_INFERENCE_CHANNEL_ID,
        (incoming) => {
          if (incoming.type !== "bi") return undefined;
          this.trace({ kind: "inference-stream-accepted", peerDeviceId: incoming.remoteNodeId });
          void this.acceptIncomingInferenceLink(incoming, client).catch((error) => {
            this.trace({ kind: "inference-stream-closed", peerDeviceId: incoming.remoteNodeId, error: asErrorMessage(error) });
          });
          return true;
        },
      );
      }
      this.started = true;
      startStage = "device-watch";
      this.devicesUnsubscribe = this.watchRuntimeDevices(client);
      // devices.start() published the exact profile once. Later capability
      // changes flow through announce(); startup does not add a second write.
      this.notify();
    } catch (error) {
      await this.cleanupFailedStart();
      throw error instanceof BrowserControlPlaneStartError
        ? error
        : new BrowserControlPlaneStartError(startStage, error);
    }
  }

  /**
   * User-initiated re-arm of OpenRTC's coordination owner (a Retry button).
   * OpenRTC keeps its own wait and Retry-After; false when nothing is started.
   */
  async reconnect(): Promise<boolean> {
    if (!this.deviceHandle) return false;
    await this.deviceHandle.reconnect();
    return true;
  }

  async stop(): Promise<void> {
    this.lifecycleVersion += 1;
    this.publishRouteChange();
    await this.startPromise?.catch(() => undefined);
    this.started = false;
    this.voiceUnsubscribe?.();
    this.voiceUnsubscribe = undefined;
    this.conversationIncomingUnsubscribe?.();
    this.conversationIncomingUnsubscribe = null;
    this.nativeConversationChannel = null;
    this.harnessIncomingUnsubscribe?.();
    this.harnessIncomingUnsubscribe = null;
    this.stopActivity?.();
    this.stopActivity = undefined;
    this.activityChannel = null;
    this.activitySent.clear();
    this.nativeHarnessChannel = null;
    this.inferenceIncomingUnsubscribe?.();
    this.inferenceIncomingUnsubscribe = null;
    for (const call of this.inferenceCalls.values()) call.reject(new Error("Avatar mesh stopped."));
    this.inferenceCalls.clear();
    this.nativeInferenceChannel = null;
    this.agentScreenUnsubscribe?.();
    this.agentScreenUnsubscribe = null;
    this.callSpeechUnsubscribe?.();
    this.callSpeechUnsubscribe = null;
    for (const unsubscribe of this.resultTransferIncomingUnsubscribes.splice(0)) unsubscribe();
    this.messageSpeechTransfers?.dispose();
    this.messageSpeechTransfers = null;
    this.resultReportTransfers?.dispose();
    this.resultReportTransfers = null;
    this.resultImageTransfers?.dispose();
    this.resultImageTransfers = null;
    this.agentScreenChannel?.close();
    this.agentScreenChannel = null;
    this.callSpeechChannel?.close();
    this.callSpeechChannel = null;
    this.closeFiles();
    this.nativeConnectionUnsubscribe?.();
    this.nativeConnectionUnsubscribe = null;
    this.screenConnections.clear();
    this.publicConnectionRuntimeDeviceIds.clear();
    this.resolvingPublicConnections.clear();
    this.nativeConversationFrames.clear();
    this.nativeHarnessFrames.clear();
    this.nativeInferenceFrames.clear();
    this.devicesUnsubscribe?.();
    this.devicesUnsubscribe = null;
    for (const link of this.conversationLinks.values()) {
      await link.close().catch(() => undefined);
    }
    this.conversationLinks.clear();
    this.conversationDialing.clear();
    for (const link of this.harnessLinks.values()) {
      await link.close().catch(() => undefined);
    }
    this.harnessLinks.clear();
    this.harnessDialing.clear();
    this.clearRemoteMeshState();
    this.clearStaleSnapshotTimer();
    this.client = null;
    this.meshStatusUnsubscribe?.();
    this.meshStatusUnsubscribe = null;
    this.meshStatus = undefined;
    const deviceHandle = this.deviceHandle;
    const rootClient = this.rootClient;
    this.deviceHandle = null;
    this.rootClient = null;
    await deviceHandle?.close().catch(() => undefined);
    await rootClient?.close().catch(() => undefined);
    this.notify();
  }

  private closeFiles(): void {
    this.filesUnsubscribe?.();
    this.filesUnsubscribe = null;
    this.filesChannel?.close();
    this.filesChannel = null;
    this.fileTransfers?.close();
    this.fileTransfers = null;
  }

  private async cleanupFailedStart(): Promise<void> {
    this.lifecycleVersion += 1;
    this.publishRouteChange();
    this.started = false;
    this.voiceUnsubscribe?.();
    this.voiceUnsubscribe = undefined;
    this.conversationIncomingUnsubscribe?.();
    this.conversationIncomingUnsubscribe = null;
    this.nativeConversationChannel = null;
    this.harnessIncomingUnsubscribe?.();
    this.harnessIncomingUnsubscribe = null;
    this.stopActivity?.();
    this.stopActivity = undefined;
    this.activityChannel = null;
    this.activitySent.clear();
    this.nativeHarnessChannel = null;
    this.inferenceIncomingUnsubscribe?.();
    this.inferenceIncomingUnsubscribe = null;
    for (const call of this.inferenceCalls.values()) call.reject(new Error("Avatar mesh stopped."));
    this.inferenceCalls.clear();
    this.nativeInferenceChannel = null;
    this.agentScreenUnsubscribe?.();
    this.agentScreenUnsubscribe = null;
    this.callSpeechUnsubscribe?.();
    this.callSpeechUnsubscribe = null;
    for (const unsubscribe of this.resultTransferIncomingUnsubscribes.splice(0)) unsubscribe();
    this.messageSpeechTransfers?.dispose();
    this.messageSpeechTransfers = null;
    this.resultReportTransfers?.dispose();
    this.resultReportTransfers = null;
    this.resultImageTransfers?.dispose();
    this.resultImageTransfers = null;
    this.agentScreenChannel?.close();
    this.agentScreenChannel = null;
    this.callSpeechChannel?.close();
    this.callSpeechChannel = null;
    this.closeFiles();
    this.nativeConnectionUnsubscribe?.();
    this.nativeConnectionUnsubscribe = null;
    this.screenConnections.clear();
    this.publicConnectionRuntimeDeviceIds.clear();
    this.resolvingPublicConnections.clear();
    this.nativeConversationFrames.clear();
    this.nativeHarnessFrames.clear();
    this.nativeInferenceFrames.clear();
    this.devicesUnsubscribe?.();
    this.devicesUnsubscribe = null;
    for (const link of this.conversationLinks.values()) {
      await link.close().catch(() => undefined);
    }
    this.conversationLinks.clear();
    this.conversationDialing.clear();
    for (const link of this.harnessLinks.values()) {
      await link.close().catch(() => undefined);
    }
    this.harnessLinks.clear();
    this.harnessDialing.clear();
    this.clearRemoteMeshState();
    this.clearStaleSnapshotTimer();
    this.client = null;
    this.meshStatusUnsubscribe?.();
    this.meshStatusUnsubscribe = null;
    this.meshStatus = undefined;
    const deviceHandle = this.deviceHandle;
    const rootClient = this.rootClient;
    this.deviceHandle = null;
    this.rootClient = null;
    await deviceHandle?.close().catch(() => undefined);
    await rootClient?.close().catch(() => undefined);
  }

  async announce(
    capabilities = this.localDevice.capabilities,
    assistantCapabilities = this.config.assistantCapabilities,
  ): Promise<void> {
    this.config.assistantCapabilities = assistantCapabilities;
    this.localDevice = createBrowserDeviceRecord({
      ...this.config,
      capabilities,
      assistantCapabilities,
    });
    this.announcedDevices.set(this.config.deviceId, this.localDevice);
    await this.updateLocalDeviceMetadata();
    this.notify();
  }

  async updateAuth(auth: AuthProvider, principalId: string): Promise<void> {
    if (principalId !== this.config.principalId) {
      throw new Error("Changing Assistant accounts requires a new OpenRTC managed session.");
    }
    if (auth.providerId !== this.authRelay.providerId) {
      throw new Error("Changing the Assistant identity provider requires a new OpenRTC capability.");
    }
    this.config.auth = auth;
  }

  private async updateLocalDeviceMetadata(): Promise<void> {
    if (!this.client || !this.started) {
      return;
    }
    const runtimeDeviceId = this.openRtcDeviceId ?? await this.deviceHandle?.localId() ?? this.config.deviceId;
    await this.client.devices.update(runtimeDeviceId, {
      deviceName: this.config.displayName,
      metadata: JSON.stringify({ role: this.config.deviceRole, assistantDevice: this.localDevice }),
    });
  }

  /** Explicit target selection; the public SDK owns readiness, recovery and retry. */
  async connectConversationDevice(approvedAssistantDeviceId: string): Promise<void> {
    this.requireApprovedConversationPeer(approvedAssistantDeviceId);
    if (!this.started || !this.deviceHandle) throw new Error("OpenRTC control plane is not started.");
    const route = this.runtimeRouteForAssistantDevice(approvedAssistantDeviceId);
    if (!route) throw new Error("Approved conversation peer is absent from the current device roster.");
    await this.deviceHandle.connect(route.runtimeDeviceId);
  }

  private requireApprovedConversationPeer(deviceId: string): void {
    const approved = this.config.approvedConversationPeerDeviceId;
    if (approved !== undefined && deviceId !== approved) {
      throw new Error("Conversation peer is outside the approved device binding.");
    }
  }

  private openRtcPeerPin(deviceId: string): string | undefined {
    return (deviceId === this.config.approvedConversationPeerDeviceId
      ? this.config.approvedOpenRtcPeerDeviceId
      : undefined) ?? this.config.lookupEnrolledOpenRtcPeer?.(deviceId);
  }

  private requireApprovedOpenRtcPeer(deviceId: string, runtimeDeviceId: string | null | undefined): void {
    const approved = this.openRtcPeerPin(deviceId);
    if (approved !== undefined && runtimeDeviceId !== approved) {
      throw new Error("OpenRTC peer is outside the approved device binding.");
    }
  }

  async sendConversationDeviceEnrollmentRequest(
    request: ConversationDeviceEnrollmentRequest,
  ): Promise<void> {
    await this.sendConversationMessage({ type: "device_enrollment_request", payload: request });
  }

  async sendConversationDeviceEnrollmentResult(
    result: ConversationDeviceEnrollmentResult,
  ): Promise<void> {
    await this.sendConversationMessage({ type: "device_enrollment_result", payload: result });
  }

  async sendConversationWorkspaceEnvelope(envelope: ConversationWorkspaceEnvelope): Promise<void> {
    await this.sendConversationMessage({ type: "workspace", payload: envelope });
  }

  /** One protected stream and action-bound receipt per ephemeral capture. */
  async sendAgentScreenFrame(targetDeviceId: string, frame: AgentScreenFrame): Promise<void> {
    this.requireApprovedConversationPeer(targetDeviceId);
    if (!this.started || !this.client) throw new Error("OpenRTC control plane is not started.");
    if (targetDeviceId === this.config.deviceId) return;
    const route = this.runtimeRouteForAssistantDevice(targetDeviceId);
    if (!route || !this.isApplicationDeviceRoutable(route.record)) {
      throw new Error("Agent screen target is not currently routable.");
    }
    const peerId = await this.nativePeerIdForAssistantDevice(targetDeviceId);
    if (!this.agentScreenChannel) throw new Error("Agent screen channel is unavailable.");
    await this.agentScreenChannel.sendFrame(peerId, frame);
    this.trace({ kind: "agent-screen-frame-acknowledged", peerDeviceId: targetDeviceId });
  }

  async sendCallSpeechFrame(targetDeviceId: string, frame: CallSpeechFrame): Promise<void> {
    this.requireApprovedConversationPeer(targetDeviceId);
    if (!this.started || !this.client) throw new Error("OpenRTC control plane is not started.");
    if (targetDeviceId === this.config.deviceId) return;
    const route = this.runtimeRouteForAssistantDevice(targetDeviceId);
    if (!route || !this.isApplicationDeviceRoutable(route.record)) throw new Error("Call speech target is not currently routable.");
    const peerId = await this.nativePeerIdForAssistantDevice(targetDeviceId);
    if (!this.callSpeechChannel) throw new Error("Call speech channel is unavailable.");
    await this.callSpeechChannel.sendFrame(peerId, frame);
    this.trace({ kind: "call-speech-frame-acknowledged", peerDeviceId: targetDeviceId });
  }

  async sendToolResultImage(targetDeviceId: string, binding: ResultImageTransferBinding, dataUrl: string, signal: AbortSignal): Promise<void> {
    this.requireApprovedConversationPeer(targetDeviceId);
    const files = this.resultImageTransfers;
    if (!this.started || !files) throw new Error("Saved image delivery is unavailable.");
    await this.waitForConversationTarget(targetDeviceId, 5_000);
    if (signal.aborted || files !== this.resultImageTransfers) throw new Error("Saved image delivery cancelled.");
    const peerId = await this.nativePeerIdForAssistantDevice(targetDeviceId);
    const file = await resultImageFile(binding, dataUrl);
    if (signal.aborted || files !== this.resultImageTransfers) throw new Error("Saved image delivery cancelled.");
    await files.send(peerId, file, { signal, transferId: binding.requestId,
      metadata: resultImageTransferMetadata(binding), integrity: "sha256" });
    this.trace({ kind: "result-image-transfer-acknowledged", peerDeviceId: targetDeviceId });
  }

  async sendMessageSpeech(targetDeviceId: string, binding: MessageSpeechBinding, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void> {
    this.requireApprovedConversationPeer(targetDeviceId);
    const files = this.messageSpeechTransfers;
    if (!this.started || !files) throw new Error("Host speech delivery is unavailable.");
    await this.waitForConversationTarget(targetDeviceId, 5_000);
    if (signal.aborted || files !== this.messageSpeechTransfers) throw new Error("Speech delivery cancelled.");
    const peerId = await this.nativePeerIdForAssistantDevice(targetDeviceId);
    const file = await messageSpeechFile(binding, bytes);
    if (signal.aborted || files !== this.messageSpeechTransfers) throw new Error("Speech delivery cancelled.");
    try {
      await files.send(peerId, file, { signal, transferId: binding.requestId,
        metadata: messageSpeechMetadata(binding), integrity: "sha256" });
    } catch (error) {
      this.trace({ kind: "message-speech-transfer-send-failed", peerDeviceId: targetDeviceId, error: asErrorMessage(error) });
      throw error;
    }
    this.trace({ kind: "message-speech-transfer-acknowledged", peerDeviceId: targetDeviceId });
  }

  async sendMarkdownReport(targetDeviceId: string, binding: ResultReportTransferBinding, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void> {
    this.requireApprovedConversationPeer(targetDeviceId);
    const files = this.resultReportTransfers;
    if (!this.started || !files) throw new Error("Report delivery is unavailable.");
    await this.waitForConversationTarget(targetDeviceId, 5_000);
    if (signal.aborted || files !== this.resultReportTransfers) throw new Error("Report delivery cancelled.");
    const peerId = await this.nativePeerIdForAssistantDevice(targetDeviceId);
    const file = await resultReportFile(binding, bytes);
    if (signal.aborted || files !== this.resultReportTransfers) throw new Error("Report delivery cancelled.");
    await files.send(peerId, file, { signal, transferId: binding.requestId,
      metadata: resultReportTransferMetadata(binding), integrity: "sha256" });
    this.trace({ kind: "result-report-transfer-acknowledged", peerDeviceId: targetDeviceId });
  }

  private readonly inferenceCalls = new Map<string, {
    deviceId: string;
    resolve: (reply: InferenceWireResponse) => void;
    reject: (error: Error) => void;
  }>();

  async requestInference(deviceId: string, request: InferenceWireRequest): Promise<InferenceWireResponse> {
    this.requireApprovedConversationPeer(deviceId);
    const channel = this.nativeInferenceChannel;
    if (!channel) throw new Error("Avatar device sync is not ready.");
    if (deviceId === this.deviceId) throw new Error("Choose an enrolled remote desktop.");
    const bytes = encodeInferenceWireMessage(request);
    const id = request.requestId;
    if (this.inferenceCalls.has(id)) throw new Error("Duplicate inference request.");
    // Bound the whole RPC, including the wait for a route. A timed-out request must
    // never be sent later when the SDK finishes resolving the peer.
    const deadline = request.method === "GET" ? 15_000 : 300_000;
    let stage = "waiting for the enrolled device";
    let expire: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<InferenceWireResponse>((resolve, reject) => {
        const call = { deviceId, resolve, reject };
        this.inferenceCalls.set(id, call);
        expire = setTimeout(() => reject(new Error(`Inference timed out while ${stage}.`)), deadline);
        void this.nativePeerIdForAssistantDevice(deviceId).then(async peer => {
          if (this.inferenceCalls.get(id) !== call) return;
          if (channel !== this.nativeInferenceChannel) throw new Error("Avatar mesh changed.");
          stage = "sending to the enrolled device";
          await this.sendNativeChannelMessage(channel, peer, bytes, request);
          stage = "waiting for the enrolled host to reply";
        }).catch(reject);
      });
    } finally {
      clearTimeout(expire);
      this.inferenceCalls.delete(id);
    }
  }

  async requestFiles(deviceId: string, message: SignedFileRequest, options: { limitMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    this.requireApprovedConversationPeer(deviceId);
    if (!this.filesChannel) throw new Error("Your devices are not connected yet.");
    return this.filesChannel.request(deviceId, message, options);
  }

  /** Sends to the peer whose request was admitted. */
  async sendFile(peerId: string, header: FileTransferHeader, source: File, signal: AbortSignal): Promise<unknown> {
    if (!this.fileTransfers) throw new Error("Your devices are not connected yet.");
    return this.fileTransfers.send(peerId, header, source, signal);
  }

  /** Best effort only. Never dial, queue or replay an interaction. */
  signalActivity(target: string): void {
    const channel = this.activityChannel;
    const now = Date.now();
    if (!channel || target === this.deviceId || (this.activitySent.get(target) ?? -Infinity) + 2000 > now) return;
    if (this.config.approvedConversationPeerDeviceId && this.config.approvedConversationPeerDeviceId !== target) return;
    const route = this.runtimeRouteForAssistantDevice(target);
    const connection = route && this.publicConnectionForRuntimeDevice(route.runtimeDeviceId);
    if (!connection) return;
    this.activitySent.set(target, now);
    void channel.sendTo(connection.peerId, { target, at: now }).catch(() => {});
  }

  async sendHarnessMessage(message: HarnessWireMessage): Promise<void> {
    this.requireApprovedConversationPeer(message.targetDeviceId);
    if (message.senderDeviceId !== this.config.deviceId) {
      throw new Error("Harness message sender does not match the local device.");
    }
    if (message.targetDeviceId === this.config.deviceId) {
      await this.deliverHarnessMessage(message, null);
      return;
    }
    if (this.nativeHarnessChannel) {
      await this.waitForConversationTarget(message.targetDeviceId, 5_000);
      const peerId = await this.nativePeerIdForAssistantDevice(message.targetDeviceId);
      const bytes = encodeHarnessWireMessage(message);
      await this.sendNativeChannelMessage(this.nativeHarnessChannel, peerId, bytes, message).catch((error: unknown) => {
        this.trace({ kind: "harness-dial-failed", peerDeviceId: message.targetDeviceId, error: asErrorMessage(error) });
        throw error;
      });
      return;
    }
    const link = await this.ensureHarnessLink(message.targetDeviceId);
    this.trace({ kind: "harness-send", peerDeviceId: message.targetDeviceId, harnessType: message.type });
    await link.send(message);
  }

  async waitForConversationTarget(
    targetDeviceId: string,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<void> {
    this.requireApprovedConversationPeer(targetDeviceId);
    const route = await this.waitForDialableConversationTarget(targetDeviceId, timeoutMs, signal);
    if (!route?.record || !this.isApplicationDeviceRoutable(route.record)) {
      throw new Error(`Conversation target ${targetDeviceId} is not currently routable.`);
    }
  }

  private async sendConversationMessage(message: ConversationWireMessage): Promise<void> {
    if (!this.started || !this.client) {
      throw new Error("OpenRTC control plane is not started.");
    }
    const senderDeviceId = conversationSenderDeviceId(message);
    const targetDeviceId = conversationTargetDeviceId(message);
    this.requireApprovedConversationPeer(targetDeviceId);
    if (senderDeviceId !== this.config.deviceId) {
      throw new Error("Conversation sender must match the local durable device identity.");
    }
    if (targetDeviceId === this.config.deviceId) {
      await this.deliverConversationMessage(message, null);
      return;
    }
    let route = this.runtimeRouteForAssistantDevice(targetDeviceId);
    let record = route?.record;
    if (record && isAssistantRuntimeDeviceActive(record) && !this.isApplicationDeviceRoutable(record)) {
      route = await this.waitForDialableConversationTarget(targetDeviceId, 5_000);
      record = route?.record;
    }
    if (!record || !this.isApplicationDeviceRoutable(record)) {
      throw new Error(`Conversation target ${targetDeviceId} is not currently routable.`);
    }
    if (this.nativeConversationChannel) {
      this.trace({ kind: "conversation-send", peerDeviceId: targetDeviceId, conversationType: message.type });
      const peerId = await this.nativePeerIdForAssistantDevice(targetDeviceId);
      const bytes = encodeConversationWireMessage(message);
      await this.sendNativeChannelMessage(this.nativeConversationChannel, peerId, bytes, message).catch((error: unknown) => {
        this.trace({ kind: "conversation-dial-failed", peerDeviceId: targetDeviceId, error: asErrorMessage(error) });
        throw error;
      });
      return;
    }
    const existingLink = this.conversationLinks.get(targetDeviceId);
    if (existingLink?.alive) {
      this.trace({
        kind: "conversation-send",
        peerDeviceId: targetDeviceId,
        conversationType: message.type,
      });
      await existingLink.send(message);
      return;
    }
    const link = await this.ensureConversationLink(targetDeviceId);
    this.trace({
      kind: "conversation-send",
      peerDeviceId: targetDeviceId,
      conversationType: message.type,
    });
    await link.send(message);
  }

  async voicePeer(deviceId: string) {
    const peerId = await this.nativePeerIdForAssistantDevice(deviceId);
    if (await this.nativeSenderForPeer(peerId) !== deviceId) throw new Error("Voice host changed.");
    const avenueId = this.deviceHandle?.id;
    if (!avenueId) throw new Error("Connect to your voice host.");
    return { peerId, avenueId };
  }

  /**
   * The peer to send to, as soon as OpenRTC reports the device routable. Every
   * OpenRTC send checks the settled route itself. `peers.waitConnected` is not
   * used here: after a route change it also waits for three quiet seconds, which
   * held back the first messages of a new connection.
   */
  private async nativePeerIdForAssistantDevice(deviceId: string): Promise<string> {
    this.requireApprovedConversationPeer(deviceId);
    if (!this.client || !this.runtimeRouteForAssistantDevice(deviceId)) {
      throw new Error(`No OpenRTC route for Assistant device ${deviceId}.`);
    }
    const route = await this.waitForDialableConversationTarget(deviceId, ASSISTANT_CONVERSATION_DIAL_TIMEOUT_MS);
    const connection = route && this.isApplicationDeviceRoutable(route.record)
      ? this.publicConnectionForRuntimeDevice(route.runtimeDeviceId)
      : undefined;
    if (connection) return connection.peerId;
    this.trace({ kind: "conversation-dial-failed", peerDeviceId: deviceId, error: "OpenRTC has no public connection for the targeted native channel." });
    throw new Error(`OpenRTC has no public connection for Assistant device ${deviceId}.`);
  }

  private async nativeSenderForPeer(peerId: string): Promise<string> {
    return (await this.resolveNativeSender(peerId)).senderDeviceId;
  }

  private async resolveNativeSender(peerId: string): Promise<{ senderDeviceId: string; openRtcDeviceId?: string }> {
    const client = this.client;
    if (!client) throw new Error("OpenRTC control plane is not started.");
    const resolved = await client.resolveStreamPeer(peerId);
    const runtimeDeviceId = resolved.deviceId ?? resolved.deviceIdHint ?? resolved.peerId;
    const route = runtimeDeviceId ? this.runtimeRouteForOpenRtcDevice(runtimeDeviceId) : undefined;
    if (!route) throw new Error("OpenRTC peer has no current durable device projection.");
    const senderDeviceId = deviceRecordFromRuntimeDevice(route.record).deviceId;
    this.requireApprovedConversationPeer(senderDeviceId);
    this.requireApprovedOpenRtcPeer(senderDeviceId, resolved.deviceId);
    return { senderDeviceId, openRtcDeviceId: resolved.deviceId ?? undefined };
  }

  private async sendNativeChannelMessage(channel: OpenRtcChannel<unknown>, peerId: string, bytes: Uint8Array, message: unknown): Promise<void> {
    if (!nativeChannelNeedsFraming(bytes)) {
      await channel.sendTo(peerId, message);
      return;
    }
    for (const frame of nativeChannelFrames(bytes)) await channel.sendTo(peerId, frame);
  }

  private async receiveNativeConversationMessage(peerId: string, value: unknown): Promise<void> {
    const { senderDeviceId, openRtcDeviceId } = await this.resolveNativeSender(peerId);
    const bytes = isNativeChannelFrame(value)
      ? this.nativeConversationFrames.accept(peerId, value)
      : new TextEncoder().encode(JSON.stringify(value));
    if (!bytes) return;
    const message = decodeConversationWireMessage(bytes);
    if (conversationSenderDeviceId(message) !== senderDeviceId) {
      throw new Error("Conversation sender does not match the admitted OpenRTC device.");
    }
    await this.deliverConversationMessage(message, null, openRtcDeviceId);
  }

  private async receiveNativeHarnessMessage(peerId: string, value: unknown): Promise<void> {
    const senderDeviceId = await this.nativeSenderForPeer(peerId);
    const bytes = isNativeChannelFrame(value)
      ? this.nativeHarnessFrames.accept(peerId, value)
      : new TextEncoder().encode(JSON.stringify(value));
    if (!bytes) return;
    const message = decodeHarnessWireMessage(bytes);
    if (message.senderDeviceId !== senderDeviceId) {
      throw new Error("Harness sender does not match the admitted OpenRTC device.");
    }
    await this.deliverHarnessMessage(message, null);
  }

  private async receiveNativeInferenceMessage(peerId: string, value: unknown): Promise<void> {
    const deviceId = await this.nativeSenderForPeer(peerId);
    const bytes = isNativeChannelFrame(value)
      ? this.nativeInferenceFrames.accept(peerId, value)
      : new TextEncoder().encode(JSON.stringify(value));
    if (!bytes) return;
    const channel = this.nativeInferenceChannel;
    if (!channel) throw new Error("Assistant inference channel is not available.");
    const message = decodeInferenceWireMessage(bytes);
    if (message.type === "inference.response") {
      const call = this.inferenceCalls.get(message.requestId);
      if (call?.deviceId === deviceId) call.resolve(message);
      return;
    }
    await this.deliverInferenceMessage(message, deviceId, async (response) => {
      const encoded = encodeInferenceWireMessage(response);
      await this.sendNativeChannelMessage(channel, peerId, encoded, response);
    });
  }

  private async deliverInferenceMessage(
    message: InferenceWireMessage,
    peerDeviceId: string,
    reply: (response: InferenceWireResponse) => Promise<void>,
  ): Promise<void> {
    if (message.type !== "inference.request") return;
    this.trace({ kind: "inference-receive", peerDeviceId });
    try {
      const response = await this.config.onInferenceMessage?.(message, peerDeviceId);
      if (response) await reply(response);
    } catch (error) {
      this.trace({ kind: "inference-handler-rejected", peerDeviceId, error: asErrorMessage(error) });
      await reply({ type: "inference.response", version: 1, requestId: message.requestId,
        status: 502, body: JSON.stringify({ error: { message: "The enrolled host could not serve this request. Check hosting and model grants." } }) });
    }
  }

  private async acceptIncomingInferenceLink(incoming: IncomingStream, client: CapabilityRuntime): Promise<void> {
    let resolved;
    try { resolved = await client.resolveStreamPeer(incoming.remoteNodeId); }
    catch (error) {
      this.trace({ kind: "inference-frame-rejected", peerDeviceId: incoming.remoteNodeId, error: `OpenRTC could not resolve the admitted stream identity: ${asErrorMessage(error)}` });
      await closeIncomingStream(incoming);
      return;
    }
    const runtimeDeviceId = resolved.deviceId ?? resolved.deviceIdHint ?? resolved.peerId;
    const route = runtimeDeviceId ? this.runtimeRouteForOpenRtcDevice(runtimeDeviceId) : undefined;
    if (!route) {
      this.trace({ kind: "inference-frame-rejected", peerDeviceId: incoming.remoteNodeId, error: "OpenRTC admitted stream has no current durable device projection." });
      await closeIncomingStream(incoming);
      return;
    }
    const admittedDeviceId = deviceRecordFromRuntimeDevice(route.record).deviceId;
    try {
      this.requireApprovedConversationPeer(admittedDeviceId);
      this.requireApprovedOpenRtcPeer(admittedDeviceId, resolved.deviceId);
    }
    catch { await closeIncomingStream(incoming); return; }
    const bi = incoming.stream as { send: WritableStream<Uint8Array>; recv: ReadableStream<Uint8Array> };
    const writer = bi.send.getWriter();
    const reader = bi.recv.getReader();
    let closed = false;
    let writeChain: Promise<void> = Promise.resolve();
    const reply = async (response: InferenceWireResponse) => {
      if (closed) throw new Error("Assistant inference stream is closed.");
      const write = writeChain.then(() => writer.write(encodeInferenceStreamFrame(response)));
      writeChain = write.catch(() => undefined);
      await write;
    };
    const decode = createInferenceStreamDecoder(
      (wireMessage) => {
        void this.deliverInferenceMessage(wireMessage, admittedDeviceId, reply).catch((error) => {
          this.trace({ kind: "inference-handler-rejected", peerDeviceId: incoming.remoteNodeId, error: asErrorMessage(error) });
        });
      },
      (error) => this.trace({ kind: "inference-frame-rejected", peerDeviceId: incoming.remoteNodeId, error: error.message }),
    );
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value?.byteLength) decode(value);
      }
    } catch (error) {
      this.trace({ kind: "inference-stream-closed", peerDeviceId: incoming.remoteNodeId, error: asErrorMessage(error) });
    } finally {
      closed = true;
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  private async waitForDialableConversationTarget(
    targetDeviceId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<RuntimeDeviceRoute | undefined> {
    const version = this.lifecycleVersion;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.routeWaiters.delete(check);
        signal?.removeEventListener("abort", check);
      };
      const settle = (route?: RuntimeDeviceRoute, error?: Error) => {
        if (finished) return;
        finished = true;
        cleanup();
        if (error) reject(error);
        else resolve(route);
      };
      const check = () => {
        if (this.lifecycleVersion !== version) {
          settle(undefined, new Error("Waiting for the conversation target was cancelled."));
          return;
        }
        if (signal?.aborted) {
          settle(undefined, signal.reason instanceof Error
            ? signal.reason
            : new Error("Waiting for the conversation target was cancelled."));
          return;
        }
        const route = this.runtimeRouteForAssistantDevice(targetDeviceId);
        if (route?.record && this.isApplicationDeviceRoutable(route.record)) settle(route);
      };
      this.routeWaiters.add(check);
      signal?.addEventListener("abort", check, { once: true });
      timer = setTimeout(() => settle(this.runtimeRouteForAssistantDevice(targetDeviceId)), Math.max(0, timeoutMs));
      check();
    });
  }

  private publishRouteChange(): void {
    for (const waiter of [...this.routeWaiters]) waiter();
  }

  private notify(): void {
    const snapshot = this.computeSnapshot();
    const key = browserMeshSnapshotKey(snapshot);
    if (key === this.lastSnapshotKey) {
      this.scheduleStaleSnapshotExpiry(snapshot);
      return;
    }
    this.lastSnapshotKey = key;
    this.currentSnapshot = snapshot;
    this.scheduleStaleSnapshotExpiry(snapshot);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
    for (const listener of this.storeListeners) {
      listener();
    }
  }

  private scheduleStaleSnapshotExpiry(snapshot: BrowserMeshSnapshot): void {
    this.clearStaleSnapshotTimer();
    const staleAt = nextSnapshotDeviceExpiryAt(snapshot);
    if (staleAt === null) {
      return;
    }
    const delayMs = Math.max(0, staleAt - Date.now());
    this.staleSnapshotTimer = setTimeout(() => {
      this.staleSnapshotTimer = null;
      this.notify();
    }, delayMs);
    (this.staleSnapshotTimer as { unref?: () => void }).unref?.();
  }

  private clearStaleSnapshotTimer(): void {
    if (this.staleSnapshotTimer) {
      clearTimeout(this.staleSnapshotTimer);
      this.staleSnapshotTimer = null;
    }
  }

  private watchRuntimeDevices(client: CapabilityRuntime): () => void {
    const apply = (devices: Array<RuntimeDevice | DeviceStatus>) => {
      this.applyRuntimeDevices(devices);
    };
    if (client.devices.watchWithStatus) {
      try {
        return client.devices.watchWithStatus(apply);
      } catch {
        // Older or partially native runtimes may expose the method before the backend supports it.
      }
    }
    return client.devices.watch(apply);
  }

  private applyRuntimeDevices(devices: Array<RuntimeDevice | DeviceStatus>): void {
    const now = Date.now();
    this.trace({
      kind: "runtime-device-snapshot",
      runtimeDevices: devices.map((device) => {
        const assistantDevice = parseDeviceMetadata(device.metadata);
        return {
          deviceId: device.deviceId,
          assistantDeviceId: assistantDevice?.deviceId ?? null,
          assistantCapabilityIds: assistantDevice?.capabilities.map((capability) => capability.id) ?? [],
          online: typeof device.online === "boolean" ? device.online : null,
          presenceStatus: "presenceStatus" in device && typeof device.presenceStatus === "string"
            ? device.presenceStatus
            : null,
          presenceUpdatedAt: "presenceUpdatedAt" in device && typeof device.presenceUpdatedAt === "number"
            ? device.presenceUpdatedAt
            : null,
          presenceExpiresAt: "presenceExpiresAt" in device && typeof device.presenceExpiresAt === "number"
            ? device.presenceExpiresAt
            : null,
          connectable: "connectable" in device && typeof device.connectable === "boolean"
            ? device.connectable
            : null,
          connectionStatus: "connectionStatus" in device && typeof device.connectionStatus === "string"
            ? device.connectionStatus
            : null,
          peerId: "peerId" in device && typeof device.peerId === "string"
            ? device.peerId
            : null,
          settledReady: "settledReady" in device && typeof device.settledReady === "boolean"
            ? device.settledReady
            : null,
          readinessState: "readinessState" in device && typeof device.readinessState === "string"
            ? device.readinessState
            : null,
          projectedActive: isAssistantRuntimeDeviceActive(device, now),
          projectedReady: this.isApplicationDeviceRoutable(device, now),
        };
      }),
    });
    this.knownDeviceIds = new Set();
    const accountDevices = new Map<string, BrowserAccountDevice>();
    for (const device of devices) {
      if (!device.deviceId) continue;
      const projected = deviceRecordFromRuntimeDevice(device);
      this.knownDeviceIds.add(device.deviceId);
      this.knownDeviceIds.add(projected.deviceId);
      if (device.deviceId === this.openRtcDeviceId || projected.deviceId === this.config.deviceId) continue;
      const online = isAssistantRuntimeDeviceActive(device, now);
      const previous = accountDevices.get(projected.deviceId);
      if (previous?.online && !online) continue;
      accountDevices.set(projected.deviceId, {
        deviceId: projected.deviceId,
        openRtcDeviceId: device.deviceId,
        displayName: projected.displayName,
        platform: projected.platform,
        online,
      });
    }
    this.accountDevices = [...accountDevices.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    this.roster = new Map(
      devices
        .filter((device) => Boolean(device.deviceId) && isAssistantRuntimeDeviceActive(device, now))
        .map((device) => [device.deviceId, device]),
    );
    for (const connection of this.screenConnections.values()) {
      if (!this.publicConnectionRuntimeDeviceIds.has(connection.peerId)) {
        this.resolvePublicConnection(connection);
      }
    }
    this.publishRouteChange();
    this.invalidateConversationLinksForChangedRoutes();
    this.invalidateHarnessLinksForChangedRoutes();
    this.pruneStaleAnnouncements(now);
    this.notify();
  }

  private clearRemoteMeshState(): void {
    this.roster.clear();
    this.knownDeviceIds = undefined;
    this.accountDevices = undefined;
    for (const deviceId of this.announcedDevices.keys()) {
      if (deviceId !== this.config.deviceId) {
        this.announcedDevices.delete(deviceId);
      }
    }
  }

  private async ensureConversationLink(deviceId: string): Promise<ConversationLink> {
    const existing = this.conversationLinks.get(deviceId);
    const currentRouteKey = this.routeKeyForAssistantDevice(deviceId);
    if (existing?.alive && (!currentRouteKey || existing.routeKey === currentRouteKey)) {
      return existing;
    }
    if (existing?.alive) {
      existing.alive = false;
      void existing.close();
    }
    if (existing) this.conversationLinks.delete(deviceId);
    const inFlight = this.conversationDialing.get(deviceId);
    if (inFlight) return inFlight;
    const dial = this.dialConversationLink(deviceId).finally(() => {
      this.conversationDialing.delete(deviceId);
    });
    this.conversationDialing.set(deviceId, dial);
    return dial;
  }

  private async dialConversationLink(deviceId: string): Promise<ConversationLink> {
    if (!this.client) throw new Error("OpenRTC control plane is not started.");
    const route = this.runtimeRouteForAssistantDevice(deviceId);
    if (!route?.record.ticket) throw new Error(`No endpoint ticket for device ${deviceId}.`);
    const record = route.record;
    const routeKey = runtimeRouteKey(route);
    this.trace({ kind: "conversation-dial-started", peerDeviceId: deviceId });
    const channel = await this.client.channels.connect(assistantConversationChannelConnectOptions({
        deviceId: route.runtimeDeviceId,
        ticket: record.ticket,
        nativeLabel: true,
      })).catch((error: unknown) => {
      this.trace({ kind: "conversation-dial-failed", peerDeviceId: deviceId, error: asErrorMessage(error) });
      throw error;
    });
    this.trace({ kind: "conversation-dial-ready", peerDeviceId: deviceId });
    const link: ConversationLink = {
      deviceId,
      routeKey,
      generation: this.nextConversationLinkGeneration++,
      alive: true,
      send: async (message) => {
        try {
          await channel.send(encodeConversationWireMessage(message));
        } catch (error) {
          link.alive = false;
          if (this.conversationLinks.get(deviceId) === link) {
            this.conversationLinks.delete(deviceId);
          }
          throw error;
        }
      },
      close: async () => {
        link.alive = false;
        await channel.close().catch(() => undefined);
      },
    };
    channel.onMessage((payload) => {
      try {
        void this.deliverConversationMessage(
          decodeConversationWireMessage(payload),
          link,
        ).catch((error) => {
          this.trace({
            kind: "conversation-handler-rejected",
            peerDeviceId: deviceId,
            error: asErrorMessage(error),
          });
        });
      } catch (error) {
        this.trace({
          kind: "conversation-frame-rejected",
          peerDeviceId: deviceId,
          error: asErrorMessage(error),
        });
      }
    });
    channel.connection?.onDisconnect?.(() => {
      link.alive = false;
      if (this.conversationLinks.get(deviceId) === link) {
        this.conversationLinks.delete(deviceId);
      }
      this.notify();
    });
    this.conversationLinks.set(deviceId, link);
    this.announcedDevices.set(deviceId, deviceRecordFromRuntimeDevice(record));
    this.notify();
    return link;
  }

  private async acceptIncomingConversationLink(
    incoming: IncomingStream,
    client: CapabilityRuntime,
  ): Promise<void> {
    let resolved;
    try {
      resolved = await client.resolveStreamPeer(incoming.remoteNodeId);
    } catch (error) {
      this.trace({
        kind: "conversation-frame-rejected",
        peerDeviceId: incoming.remoteNodeId,
        error: `OpenRTC could not resolve the admitted stream identity: ${asErrorMessage(error)}`,
      });
      await closeIncomingStream(incoming);
      return;
    }
    const runtimeDeviceId = resolved.deviceId ?? resolved.deviceIdHint ?? resolved.peerId;
    const route = runtimeDeviceId
      ? this.runtimeRouteForOpenRtcDevice(runtimeDeviceId)
      : undefined;
    if (!route) {
      this.trace({
        kind: "conversation-frame-rejected",
        peerDeviceId: incoming.remoteNodeId,
        error: "OpenRTC admitted stream has no current durable device projection.",
      });
      await closeIncomingStream(incoming);
      return;
    }
    const admittedDeviceId = deviceRecordFromRuntimeDevice(route.record).deviceId;
    try {
      this.requireApprovedConversationPeer(admittedDeviceId);
      this.requireApprovedOpenRtcPeer(admittedDeviceId, resolved.deviceId);
    }
    catch { await closeIncomingStream(incoming); return; }
    const bi = incoming.stream as {
      send: WritableStream<Uint8Array>;
      recv: ReadableStream<Uint8Array>;
    };
    const writer = bi.send.getWriter();
    const reader = bi.recv.getReader();
    let closed = false;
    let writeChain: Promise<void> = Promise.resolve();
    const link: ConversationLink = {
      deviceId: admittedDeviceId,
      routeKey: runtimeRouteKey(route),
      generation: this.nextConversationLinkGeneration++,
      alive: true,
      send: async (message) => {
        if (closed) throw new Error("Assistant conversation stream is closed.");
        const write = writeChain.then(() => writer.write(encodeConversationStreamFrame(message)));
        writeChain = write.catch(() => undefined);
        await write;
      },
      close: async () => {
        closed = true;
        link.alive = false;
        await writer.close().catch(() => undefined);
      },
    };
    const decode = createConversationStreamDecoder(
      (message) => {
        void this.deliverConversationMessage(message, link, resolved.deviceId ?? undefined).catch((error) => {
          this.trace({
            kind: "conversation-handler-rejected",
            peerDeviceId: incoming.remoteNodeId,
            error: asErrorMessage(error),
          });
        });
      },
      (error) => {
        this.trace({
          kind: "conversation-frame-rejected",
          peerDeviceId: incoming.remoteNodeId,
          error: error.message,
        });
      },
    );
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value?.byteLength) decode(value);
      }
    } catch (error) {
      this.trace({
        kind: "conversation-stream-closed",
        peerDeviceId: incoming.remoteNodeId,
        error: asErrorMessage(error),
      });
    } finally {
      closed = true;
      link.alive = false;
      if (link.deviceId && this.conversationLinks.get(link.deviceId) === link) {
        this.conversationLinks.delete(link.deviceId);
      }
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
      this.notify();
    }
  }

  private async deliverConversationMessage(
    message: ConversationWireMessage,
    link: ConversationLink | null,
    openRtcSenderDeviceId?: string,
  ): Promise<void> {
    const senderDeviceId = conversationSenderDeviceId(message);
    const targetDeviceId = conversationTargetDeviceId(message);
    this.requireApprovedConversationPeer(senderDeviceId);
    if (senderDeviceId === this.config.deviceId && link) return;
    if (targetDeviceId !== this.config.deviceId) return;
    if (link) {
      if (link.deviceId !== senderDeviceId) {
        return;
      }
      const current = this.conversationLinks.get(senderDeviceId);
      if (current && current !== link) {
        if (current.generation > link.generation) {
          return;
        }
        current.alive = false;
        void current.close();
      }
      if (current !== link) {
        this.conversationLinks.set(senderDeviceId, link);
        this.notify();
      }
    }
    this.trace({
      kind: "conversation-receive",
      peerDeviceId: senderDeviceId,
      conversationType: message.type,
    });
    if (message.type === "device_enrollment_result" && openRtcSenderDeviceId) {
      await this.config.onConversationMessage?.(message, openRtcSenderDeviceId);
    } else {
      await this.config.onConversationMessage?.(message);
    }
  }

  private async ensureHarnessLink(deviceId: string): Promise<HarnessLink> {
    const existing = this.harnessLinks.get(deviceId);
    const currentRouteKey = this.routeKeyForAssistantDevice(deviceId);
    if (existing?.alive && (!currentRouteKey || existing.routeKey === currentRouteKey)) return existing;
    if (existing?.alive) { existing.alive = false; void existing.close(); }
    if (existing) this.harnessLinks.delete(deviceId);
    const inFlight = this.harnessDialing.get(deviceId);
    if (inFlight) return inFlight;
    const dial = this.dialHarnessLink(deviceId).finally(() => this.harnessDialing.delete(deviceId));
    this.harnessDialing.set(deviceId, dial);
    return dial;
  }

  private async dialHarnessLink(deviceId: string): Promise<HarnessLink> {
    if (!this.client) throw new Error("OpenRTC control plane is not started.");
    const route = this.runtimeRouteForAssistantDevice(deviceId);
    if (!route?.record.ticket) throw new Error(`No endpoint ticket for device ${deviceId}.`);
    const channel = await this.client.channels.connect(assistantHarnessChannelConnectOptions({
      deviceId: route.runtimeDeviceId,
      ticket: route.record.ticket,
      nativeLabel: true,
    }));
    const link: HarnessLink = {
      deviceId,
      routeKey: runtimeRouteKey(route),
      generation: this.nextHarnessLinkGeneration++,
      alive: true,
      send: async (message) => {
        try { await channel.send(encodeHarnessWireMessage(message)); }
        catch (error) {
          link.alive = false;
          if (this.harnessLinks.get(deviceId) === link) this.harnessLinks.delete(deviceId);
          throw error;
        }
      },
      close: async () => { link.alive = false; await channel.close().catch(() => undefined); },
    };
    channel.onMessage((payload) => {
      try {
        void this.deliverHarnessMessage(decodeHarnessWireMessage(payload), link).catch((error) => {
          this.trace({ kind: "harness-handler-rejected", peerDeviceId: deviceId, error: asErrorMessage(error) });
        });
      } catch (error) {
        this.trace({ kind: "harness-frame-rejected", peerDeviceId: deviceId, error: asErrorMessage(error) });
      }
    });
    channel.connection?.onDisconnect?.(() => {
      link.alive = false;
      if (this.harnessLinks.get(deviceId) === link) this.harnessLinks.delete(deviceId);
      this.notify();
    });
    this.harnessLinks.set(deviceId, link);
    return link;
  }

  private async acceptIncomingHarnessLink(incoming: IncomingStream, client: CapabilityRuntime): Promise<void> {
    let resolved;
    try { resolved = await client.resolveStreamPeer(incoming.remoteNodeId); }
    catch (error) {
      this.trace({ kind: "harness-frame-rejected", peerDeviceId: incoming.remoteNodeId, error: `OpenRTC could not resolve the admitted stream identity: ${asErrorMessage(error)}` });
      await closeIncomingStream(incoming);
      return;
    }
    const runtimeDeviceId = resolved.deviceId ?? resolved.deviceIdHint ?? resolved.peerId;
    const route = runtimeDeviceId ? this.runtimeRouteForOpenRtcDevice(runtimeDeviceId) : undefined;
    if (!route) {
      this.trace({ kind: "harness-frame-rejected", peerDeviceId: incoming.remoteNodeId, error: "OpenRTC admitted stream has no current durable device projection." });
      await closeIncomingStream(incoming);
      return;
    }
    const admittedDeviceId = deviceRecordFromRuntimeDevice(route.record).deviceId;
    try {
      this.requireApprovedConversationPeer(admittedDeviceId);
      this.requireApprovedOpenRtcPeer(admittedDeviceId, resolved.deviceId);
    }
    catch { await closeIncomingStream(incoming); return; }
    const bi = incoming.stream as { send: WritableStream<Uint8Array>; recv: ReadableStream<Uint8Array> };
    const writer = bi.send.getWriter();
    const reader = bi.recv.getReader();
    let closed = false;
    let writeChain: Promise<void> = Promise.resolve();
    const link: HarnessLink = {
      deviceId: admittedDeviceId,
      routeKey: runtimeRouteKey(route),
      generation: this.nextHarnessLinkGeneration++,
      alive: true,
      send: async (message) => {
        if (closed) throw new Error("Assistant harness stream is closed.");
        const write = writeChain.then(() => writer.write(encodeHarnessStreamFrame(message)));
        writeChain = write.catch(() => undefined);
        await write;
      },
      close: async () => { closed = true; link.alive = false; await writer.close().catch(() => undefined); },
    };
    const decode = createHarnessStreamDecoder(
      (message) => {
        void this.deliverHarnessMessage(message, link).catch((error) => {
          this.trace({ kind: "harness-handler-rejected", peerDeviceId: incoming.remoteNodeId, error: asErrorMessage(error) });
        });
      },
      (error) => this.trace({ kind: "harness-frame-rejected", peerDeviceId: incoming.remoteNodeId, error: error.message }),
    );
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value?.byteLength) decode(value);
      }
    } catch (error) {
      this.trace({ kind: "harness-stream-closed", peerDeviceId: incoming.remoteNodeId, error: asErrorMessage(error) });
    } finally {
      closed = true;
      link.alive = false;
      if (this.harnessLinks.get(link.deviceId) === link) this.harnessLinks.delete(link.deviceId);
      try { reader.releaseLock(); } catch { /* already released */ }
      this.notify();
    }
  }

  private async deliverHarnessMessage(message: HarnessWireMessage, link: HarnessLink | null): Promise<void> {
    this.requireApprovedConversationPeer(message.senderDeviceId);
    if (message.senderDeviceId === this.config.deviceId && link) return;
    if (message.targetDeviceId !== this.config.deviceId) return;
    if (link) {
      if (link.deviceId !== message.senderDeviceId) return;
      const current = this.harnessLinks.get(message.senderDeviceId);
      if (current && current !== link) {
        if (current.generation > link.generation) return;
        current.alive = false;
        void current.close();
      }
      if (current !== link) this.harnessLinks.set(message.senderDeviceId, link);
    }
    this.trace({ kind: "harness-receive", peerDeviceId: message.senderDeviceId, harnessType: message.type });
    await this.config.onHarnessMessage?.(message);
  }

  private isApplicationDeviceRoutable(
    device: RuntimeDevice | DeviceStatus,
    now = Date.now(),
  ): boolean {
    if (!isAssistantRuntimeDeviceActive(device, now)) return false;
    if (hasRuntimeRouteStatus(device) ? !isDeviceRoutable(device) : !isDeviceConnectable(device)) return false;
    if (!this.nativeConversationChannel && !isTauriEnvironment()) return true;
    // A settled transport peer is not sufficient for Avenue.channel().sendTo().
    // That public channel sends through the capability's current Connection.
    // onConnection replays current connections and reports future replacements.
    return Boolean(this.publicConnectionForRuntimeDevice(device.deviceId));
  }

  private publicConnectionForRuntimeDevice(runtimeDeviceId: string): OpenRtcConnection | undefined {
    // One device can hold several connections OpenRTC has not closed yet, such
    // as a reloaded browser tab's. The newest one is the device's live session;
    // an older one may no longer have a native route.
    for (const [peerId, resolvedDeviceId] of [...this.publicConnectionRuntimeDeviceIds].reverse()) {
      if (
        resolvedDeviceId !== runtimeDeviceId
        && this.runtimeRouteForAssistantDevice(resolvedDeviceId)?.runtimeDeviceId !== runtimeDeviceId
      ) continue;
      const connection = this.screenConnections.get(peerId);
      if (connection) return connection;
    }
    return undefined;
  }

  private resolvePublicConnection(connection: OpenRtcConnection): void {
    const client = this.client;
    const peerId = connection.peerId;
    if (!client || this.resolvingPublicConnections.has(peerId)) return;
    const version = this.lifecycleVersion;
    this.resolvingPublicConnections.add(peerId);
    void client.resolveStreamPeer(peerId).then((resolved) => {
      if (version !== this.lifecycleVersion || this.screenConnections.get(peerId) !== connection) return;
      const runtimeDeviceId = resolved.deviceId ?? resolved.deviceIdHint;
      if (!runtimeDeviceId) return;
      this.publicConnectionRuntimeDeviceIds.set(peerId, runtimeDeviceId);
      this.applicationRouteRevision += 1;
      this.trace({ kind: "native-public-connection-resolved", peerDeviceId: runtimeDeviceId });
      this.publishRouteChange();
      this.notify();
    }).catch((error: unknown) => {
      this.trace({ kind: "native-public-connection-unresolved", peerDeviceId: peerId, error: asErrorMessage(error) });
    }).finally(() => {
      if (version === this.lifecycleVersion && this.screenConnections.get(peerId) === connection) {
        this.resolvingPublicConnections.delete(peerId);
      }
    });
  }

  private runtimeRouteForAssistantDevice(deviceId: string): RuntimeDeviceRoute | undefined {
    const pin = this.openRtcPeerPin(deviceId);
    if (pin !== undefined) {
      const record = this.roster.get(pin);
      return record && deviceRecordFromRuntimeDevice(record).deviceId === deviceId
        ? { runtimeDeviceId: pin, record }
        : undefined;
    }
    const direct = this.roster.get(deviceId);
    if (direct) {
      return { runtimeDeviceId: deviceId, record: direct };
    }
    for (const [runtimeDeviceId, record] of this.roster) {
      if (deviceRecordFromRuntimeDevice(record).deviceId === deviceId) {
        return { runtimeDeviceId, record };
      }
    }
    return undefined;
  }

  private runtimeRouteForOpenRtcDevice(deviceId: string): RuntimeDeviceRoute | undefined {
    const direct = this.roster.get(deviceId);
    if (direct) return { runtimeDeviceId: deviceId, record: direct };
    for (const [runtimeDeviceId, record] of this.roster) {
      if (record.deviceId === deviceId) return { runtimeDeviceId, record };
    }
    return undefined;
  }

  private routeKeyForAssistantDevice(deviceId: string): string | null {
    const route = this.runtimeRouteForAssistantDevice(deviceId);
    return route ? runtimeRouteKey(route) : null;
  }

  private invalidateConversationLinksForChangedRoutes(): void {
    for (const [deviceId, link] of this.conversationLinks) {
      const currentRouteKey = this.routeKeyForAssistantDevice(deviceId);
      if (currentRouteKey && link.routeKey === currentRouteKey) {
        continue;
      }
      this.conversationLinks.delete(deviceId);
      link.alive = false;
      void link.close();
    }
  }

  private invalidateHarnessLinksForChangedRoutes(): void {
    for (const [deviceId, link] of this.harnessLinks) {
      const currentRouteKey = this.routeKeyForAssistantDevice(deviceId);
      if (currentRouteKey && link.routeKey === currentRouteKey) continue;
      this.harnessLinks.delete(deviceId);
      link.alive = false;
      void link.close();
    }
  }

  private pruneStaleAnnouncements(now = Date.now()): void {
    for (const [deviceId, device] of this.announcedDevices) {
      if (deviceId !== this.config.deviceId && !isFreshDeviceRecord(device, now)) {
        this.announcedDevices.delete(deviceId);
      }
    }
  }

  private trace(event: Omit<BrowserControlPlaneTraceEvent, "deviceId">): void {
    this.config.onTrace?.({ ...event, deviceId: this.config.deviceId });
  }
}

export function assistantUserScopedOpenRtcOptions(
  config: Pick<
    BrowserOpenRtcControlPlaneConfig,
    "apiKey" | "auth"
  >,
): Options {
  return {
    apiKey: config.apiKey,
    auth: config.auth,
    // Assistant enrolls retained devices; session-only keys cannot certify them.
    // OpenRTC owns key protection and persistence (native storage is unaffected).
    trust: { browserPersistence: "persistent" },
    transports: { iroh: true, webrtc: true, moq: false },
  };
}

async function createControlPlaneClient(
  options: Options,
  runtime: OpenRtcControlPlaneRuntime = "auto",
  clientFactory?: OpenRtcClientFactory,
): Promise<OpenRTCRootClient> {
  const useNative = runtime === "native" || (runtime === "auto" && isTauriEnvironment());
  if (useNative) {
    // Keep native SDK + Tauri bridge out of the hosted web graph until a
    // Tauri shell actually needs them.
    const [{ OpenRTC }, { createBridge }] = await Promise.all([
      import("openrtc/native"),
      import("openrtc-tauri/ipc"),
    ]);
    return OpenRTC(options, createBridge());
  }
  if (!clientFactory) {
    throw new Error(
      "A browser OpenRTC client factory is required for the web app.",
    );
  }
  return clientFactory(options);
}

/** Read the native SDK installation ID without starting a devices avenue. */
export async function nativeOpenRtcDeviceId(apiKey: string): Promise<string> {
  const root = await createControlPlaneClient({ apiKey }, "native");
  try {
    return await root.devices.localId();
  } finally {
    await root.close();
  }
}

export function createBrowserCapability(params: {
  id: string;
  label: string;
  kind: CapabilityRecord["kind"];
  risk?: CapabilityRecord["risk"];
  permissions?: CapabilityRecord["permissions"];
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  source?: string;
}): CapabilityRecord {
  return {
    id: params.id,
    label: params.label,
    kind: params.kind,
    permissions: params.permissions ?? ["read"],
    risk: params.risk ?? "low",
    inputSchema: params.inputSchema ?? { type: "object" },
    outputSchema: params.outputSchema,
    policy: "allow",
    source: params.source ?? "browser",
    staleAfterMs: 120_000,
    observedAt: new Date().toISOString(),
  };
}

export function browserOpenRtcConfigFromEnv(
  options: BrowserOpenRtcEnvConfigOptions,
): AssistantBrowserOpenRtcResolvedConfig | null {
  const env = options.env;
  const apiKey = env.VITE_OPENRTC_API_KEY;
  if (!apiKey) {
    return null;
  }
  return {
    apiKey,
    runtime: browserOpenRtcRuntimeFromEnv(env.VITE_OPENRTC_RUNTIME),
    deviceId: stableBrowserDeviceId({
      deferDeviceId: options.deferDeviceId,
      configuredDeviceId: env.VITE_OPENRTC_DEVICE_ID,
      storageKey: options.deviceIdStorageKey,
      prefix: options.deviceIdPrefix,
      storage: options.storage,
    }),
    displayName: env.VITE_OPENRTC_DEVICE_NAME || options.defaultDisplayName,
  };
}

export function assistantBrowserOpenRtcConfigFromEnv(
  options: AssistantBrowserOpenRtcConfigOptions,
): AssistantBrowserOpenRtcResolvedConfig | null {
  const defaults = assistantBrowserDeviceDefaults(options.role);
  return browserOpenRtcConfigFromEnv({
    ...defaults,
    env: options.env,
    storage: options.storage,
    deferDeviceId: options.deferDeviceId,
  });
}

export function createAssistantBrowserOpenRtcControlPlaneFromEnv(
  options: AssistantBrowserOpenRtcControlPlaneOptions,
): BrowserOpenRtcControlPlane | null {
  const config = assistantBrowserOpenRtcConfigFromEnv(options);
  if (!config) {
    return null;
  }
  return createAssistantBrowserOpenRtcControlPlane({
    ...config,
    principalId: options.principalId,
    auth: options.auth,
    clientFactory: options.clientFactory,
    capabilities: options.capabilities,
    assistantCapabilities: options.assistantCapabilities,
    deviceStartupPolicy: options.deviceStartupPolicy,
    approvedConversationPeerDeviceId: options.approvedConversationPeerDeviceId,
    approvedOpenRtcPeerDeviceId: options.approvedOpenRtcPeerDeviceId,
    lookupEnrolledOpenRtcPeer: options.lookupEnrolledOpenRtcPeer,
    initializeDeviceId: options.initializeDeviceId,
    deviceRole: options.deviceRole,
    onConversationMessage: options.onConversationMessage,
    onRemoteActivity: options.onRemoteActivity,
    onHarnessMessage: options.onHarnessMessage,
    onInferenceMessage: options.onInferenceMessage,
    onAgentScreenFrame: options.onAgentScreenFrame,
    onVoiceStream: options.onVoiceStream,
    onCallSpeechFrame: options.onCallSpeechFrame,
    enableResultReports: options.enableResultReports,
    enableMessageSpeech: options.enableMessageSpeech,
    createMessageSpeechSink: options.createMessageSpeechSink,
    createResultReportSink: options.createResultReportSink,
    enableToolResultImages: options.enableToolResultImages,
    createToolResultImageSink: options.createToolResultImageSink,
    onTrace: options.onTrace,
  });
}

function conversationSenderDeviceId(message: ConversationWireMessage): string {
  return message.payload.senderDeviceId;
}

function conversationTargetDeviceId(message: ConversationWireMessage): string {
  return message.payload.targetDeviceId;
}

export function createAssistantBrowserOpenRtcControlPlane(
  config: AssistantBrowserOpenRtcControlPlaneConfig,
): BrowserOpenRtcControlPlane {
  return new BrowserOpenRtcControlPlane(config);
}

function browserOpenRtcRuntimeFromEnv(value: string | undefined): OpenRtcControlPlaneRuntime {
  if (value === "browser" || value === "native" || value === "auto") {
    return value;
  }
  return "auto";
}

function assistantBrowserDeviceDefaults(role: AssistantBrowserDeviceRole): Pick<
  BrowserOpenRtcEnvConfigOptions,
  "deviceIdStorageKey" | "deviceIdPrefix" | "defaultDisplayName"
> {
  if (role === "desktop") {
    return {
      deviceIdStorageKey: "openrtc-assistant.desktop.deviceId",
      deviceIdPrefix: "desktop",
      defaultDisplayName: "Desktop",
    };
  }
  return {
    deviceIdStorageKey: "openrtc-assistant.mobile.deviceId",
    deviceIdPrefix: "mobile",
    defaultDisplayName: controllerDeviceName(globalThis.navigator),
  };
}

/** What the person calls the device in their hand. iOS gives apps no more specific name. */
export function controllerDeviceName(device?: Pick<Navigator, "userAgent" | "maxTouchPoints">): string {
  const agent = device?.userAgent ?? "";
  if (/iphone/i.test(agent)) return "iPhone";
  // An iPad's web view calls itself a Mac; no Mac has a touch screen.
  if (/ipad/i.test(agent) || (/mac/i.test(agent) && (device?.maxTouchPoints ?? 0) > 1)) return "iPad";
  return /android/i.test(agent) ? "Android device" : "Browser";
}

function stableBrowserDeviceId(params: {
  configuredDeviceId?: string;
  deferDeviceId?: boolean;
  storageKey: string;
  prefix: string;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}): string {
  if (params.configuredDeviceId) {
    return params.configuredDeviceId;
  }
  const storage = params.storage ?? globalThis.localStorage;
  try {
    const existing = storage?.getItem(params.storageKey);
    if (existing) {
      return existing;
    }
    if (params.deferDeviceId) return "";
    const next = `${params.prefix}-${randomId()}`;
    storage?.setItem(params.storageKey, next);
    return next;
  } catch {
    return params.deferDeviceId ? "" : `${params.prefix}-${randomId()}`;
  }
}

function createBrowserDeviceRecord(config: BrowserOpenRtcControlPlaneConfig): DeviceRecord {
  const observedAt = new Date().toISOString();
  return {
    deviceId: config.deviceId,
    displayName: config.displayName,
    platform: browserPlatform(),
    arch: "unknown",
    hostname: globalThis.location?.hostname || "browser",
    trust: "paired",
    lastSeenAt: observedAt,
    assistantCapabilities: config.assistantCapabilities,
    capabilities: (config.capabilities ?? []).map((capability) => ({ ...capability, observedAt })),
  };
}

function deviceRecordFromRuntimeDevice(device: RuntimeDevice): DeviceRecord {
  const parsed = parseDeviceMetadata(device.metadata);
  if (parsed) {
    // OpenRTC presence is the sole discovery authority. Only the named
    // Assistant conversation channel is projected here; Fabric tools and
    // provider leases never enter Assistant presence metadata.
    return parsed;
  }
  return {
    deviceId: device.deviceId,
    displayName: device.deviceName || device.deviceId,
    platform: device.platformType === "ios" || device.platformType === "android" ? device.platformType : "browser",
    arch: "unknown",
    hostname: "openrtc",
    trust: "paired",
    lastSeenAt: normalizeDate(device.lastSeenAt),
    capabilities: [],
  };
}

function parseDeviceMetadata(metadata: string | undefined): DeviceRecord | null {
  if (!metadata) {
    return null;
  }
  try {
    const parsed = JSON.parse(metadata) as { assistantDevice?: DeviceRecord };
    return parsed.assistantDevice ?? null;
  } catch {
    return null;
  }
}

function normalizeDate(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function isAssistantRuntimeDeviceActive(
  device: RuntimeDevice | DeviceStatus,
  now = Date.now(),
): boolean {
  if ("presenceStatus" in device) {
    // The native status store is OpenRTC's lifecycle authority. A settled
    // route remains usable even if its last presence timestamp has aged, and
    // Assistant must not retire it with an independent clock.
    if (hasRuntimeRouteStatus(device) && isDeviceRoutable(device)) return true;
    return device.presenceStatus === "online"
      || (device.presenceStatus !== "offline" && device.online === true);
  }
  return isActiveRuntimeDevice(device, now);
}

export function isActiveRuntimeDevice(
  device: Pick<RuntimeDevice, "online" | "lastSeenAt" | "updatedAt" | "createdAt" | "expiresAt">,
  now = Date.now(),
): boolean {
  return isRuntimeDeviceActive(device, { now, staleAfterMs: ASSISTANT_DEVICE_STALE_AFTER_MS });
}

function hasRuntimeRouteStatus(
  device: RuntimeDevice | DeviceStatus,
): device is DeviceStatus {
  return "settledReady" in device || "readinessState" in device || "connectionStatus" in device;
}

export function isFreshDeviceRecord(device: DeviceRecord, now = Date.now()): boolean {
  const deviceSeenAt = Date.parse(device.lastSeenAt);
  if (!Number.isNaN(deviceSeenAt) && deviceSeenAt + ASSISTANT_DEVICE_STALE_AFTER_MS <= now) {
    return false;
  }
  return device.capabilities.every((capability) => {
    const observedAt = Date.parse(capability.observedAt);
    return Number.isNaN(observedAt) || observedAt + capability.staleAfterMs > now;
  });
}

function nextSnapshotDeviceExpiryAt(snapshot: BrowserMeshSnapshot): number | null {
  let next: number | null = null;
  for (const device of snapshot.connectedDevices) {
    next = earlierExpiry(next, deviceRecordExpiryAt(device));
  }
  return next;
}

function deviceRecordExpiryAt(device: DeviceRecord): number | null {
  let expiresAt: number | null = null;
  const deviceSeenAt = Date.parse(device.lastSeenAt);
  if (!Number.isNaN(deviceSeenAt)) {
    expiresAt = deviceSeenAt + ASSISTANT_DEVICE_STALE_AFTER_MS;
  }
  for (const capability of device.capabilities) {
    const observedAt = Date.parse(capability.observedAt);
    if (!Number.isNaN(observedAt)) {
      expiresAt = earlierExpiry(expiresAt, observedAt + capability.staleAfterMs);
    }
  }
  return expiresAt;
}

function earlierExpiry(current: number | null, candidate: number | null): number | null {
  if (candidate === null) {
    return current;
  }
  return current === null ? candidate : Math.min(current, candidate);
}

function browserPlatform(): DeviceRecord["platform"] {
  const ua = globalThis.navigator?.userAgent?.toLowerCase() ?? "";
  if (ua.includes("iphone") || ua.includes("ipad")) {
    return "ios";
  }
  if (ua.includes("android")) {
    return "android";
  }
  return "browser";
}

function isTauriEnvironment(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const candidate = window as {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
    __TAURI_IPC__?: unknown;
  };
  return Boolean(
    candidate.__TAURI_INTERNALS__
      || candidate.__TAURI_IPC__
      || candidate.__TAURI__
      || window.location?.protocol === "tauri:"
      || window.location?.hostname === "tauri.localhost",
  );
}

function hasCapability(device: DeviceRecord, capabilityId: string): boolean {
  return device.capabilities.some((capability) => capability.id === capabilityId);
}

function browserMeshSnapshotKey(snapshot: BrowserMeshSnapshot): string {
  const summarizeDevice = (device: DeviceRecord) => ({
    deviceId: device.deviceId,
    displayName: device.displayName,
    platform: device.platform,
    capabilities: device.capabilities.map((capability) => capability.id).sort(),
  });
  return JSON.stringify({
    localDeviceId: snapshot.localDevice.deviceId,
    connectedDevices: snapshot.connectedDevices.map(summarizeDevice),
    llmDevices: snapshot.llmDevices.map((device) => device.deviceId).sort(),
    conversationHostCandidates: (snapshot.conversationHostCandidates ?? [])
      .map((device) => device.deviceId)
      .sort(),
    applicationRouteRevision: snapshot.applicationRouteRevision ?? 0,
    knownDeviceIds: snapshot.knownDeviceIds ?? null,
    accountDevices: snapshot.accountDevices ?? null,
    meshStatus: snapshot.meshStatus ? {
      state: snapshot.meshStatus.state,
      code: snapshot.meshStatus.failure?.code ?? null,
      httpStatus: snapshot.meshStatus.failure?.httpStatus ?? null,
    } : null,
  });
}

function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function closeIncomingStream(incoming: IncomingStream): Promise<void> {
  const stream = incoming.stream as {
    send?: WritableStream<Uint8Array>;
    recv?: ReadableStream<Uint8Array>;
  };
  await stream.recv?.cancel("Assistant rejected unresolved incoming identity").catch(() => undefined);
  const writer = stream.send?.getWriter();
  if (!writer) return;
  try {
    await writer.abort("Assistant rejected unresolved incoming identity");
  } catch {
    // The remote may already have closed the rejected stream.
  } finally {
    try {
      writer.releaseLock();
    } catch {
      // already released
    }
  }
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export * from "./speech/responseSpeech.js";

export * from "./conversation/deviceState.js";

function isFreshActivity(value: unknown, target: string): boolean {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const pulse = value as { target?: unknown; at?: unknown };
  return pulse.target === target && typeof pulse.at === "number" && Math.abs(Date.now() - pulse.at) <= 15_000;
}
