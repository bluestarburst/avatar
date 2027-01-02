import type { HostMaintenanceRequest, HostMaintenanceResult, ProfileTemplate, ReplicatedTranscript } from "@assistant/core/conversation";
import { approvalSummaries, DEFAULT_AGENT_ID, logConversation, mainThreadId, profileModelConfigId, readLogWorkspace, type CanonicalConversationPart } from "@assistant/core/conversation";

type VisibleReply = { messageId: string; role: "user" | "assistant" | "system"; status: string; text: string; parts: readonly CanonicalConversationPart[] };
import { agentPromptSubmission } from "./agentPrompt.js";
import { ControllerTurns } from "./controllerTurns.js";
import { selectHostFromProfilePriority } from "@assistant/core/conversation";
import { MessageSpeechReceiver, speechDigest, type MessageSpeechContext, type MessageSpeechRequest, type MessageSpeechVoiceStatus } from "@assistant/core/conversation";
import {
  assistantBrowserOpenRtcConfigFromEnv,
  openRtcStartupFailureMessage,
  createAssistantBrowserOpenRtcControlPlane,
  createBrowserCapability,
  DeviceFiles,
  nativeFileStore,
  type FileStore,
  type BrowserMeshSnapshot,
  type OpenRtcControlPlaneRuntime,
  type OpenRtcClientFactory,
  type AgentScreenFrame,
} from "@assistant/core/browser";
import type { AssistantOpenRtcSession } from "@assistant/core/auth";
type AssistantOpenRtcAuth = AssistantOpenRtcSession["auth"];
import { invoke } from "@tauri-apps/api/core";
import { createMobileHistoryReplication, type MobileHistoryReplication } from "./replicatedHistory/mobileHistoryReplication.js";
import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  ConversationWorkspaceController,
  type ApprovalChoice,
  isReplicationPayload,
  type HistoryReplication,
  type NativeReplicaInvoke,
  type NativeReplicaRequest,
  InMemoryConversationWorkspaceClientStore,
  type ConversationWorkspaceClientSnapshot,
  type MemoryControlResult,
  type DeviceSigningIdentity,
  DeviceEnrollmentExchange,
  type ReadOnlyMemoryControlRequest,
  type ConversationWireMessage,
  type MarkdownReport,
  type ToolResultImage,
  DEVICE_ACCESS_REVOKED,
  verifyDeviceEnrollmentResult,
} from "@assistant/core/conversation";
import {
  EMPTY_HARNESS_FLEET_PROJECTION,
  HarnessRpcError,
  roleExecuteResultSchema,
  type RoleExecutionCallInput,
  type RoleExecuteResult,
  InMemoryHarnessDeliveryRepository,
  catalogFromLegacyModelStatus,
  createHarnessId,
  deviceModelCatalogSchema,
  harnessCommandEnvelopeSchema,
  harnessDescriptorSchema,
  harnessModelStatusSchema,
  hermesJobSchema,
  jobMigrationSchema,
  reduceHarnessFleetEvent,
  type DeviceModelCatalog,
  type HarnessDeliveryRepository,
  type HarnessCommand,
  type HarnessFleetProjection,
  type HarnessResultEnvelope,
  type HarnessModelStatus,
  type HarnessWireMessage,
  type HermesJob,
} from "@assistant/core/harness-fleet";
import { createDeviceSigningIdentity } from "@assistant/core/conversation";
import { emitE2eEvent, isE2eEnabled } from "./e2e.js";
import { deviceDebugErrorCode, deviceDebugErrorTerms, emitDeviceDebugEvent, isDeviceDebugEnabled } from "./deviceDebug.js";
import { isNativeShell } from "./nativeShell.js";
import { writeCachedTranscript } from "./transcriptCache.js";
import { WARM_HISTORY_MAX_TURNS, transcriptFromWarmTurns } from "./warmHistory.js";
import {
  createClientDeviceEnrollmentRequest,
  loadOrCreateClientDeviceIdentity,
  nativeAwareMobileDeviceEnrollmentPersistence,
  type EnrolledHost,
  type EnrolledComputerKey,
  type MobileDeviceEnrollmentPersistence,
} from "./deviceEnrollmentClient.js";
import {
  hasMobileConversationWorkspaceStore,
  hasNativeMobileConversationWorkspaceStore,
  initializeMobileConversationStore,
  loadMobileConversationWorkspaceState,
  type MobileConversationWorkspaceIntent,
  saveMobileConversationWorkspaceIntent,
} from "./mobileConversationStore.js";
import { MobileResultReports, openReceivedReport, type ResultReportContext } from "./resultReports.js";
import { MobileResultMedia, nativeResultMediaStorage, browserResultMediaStorage, type ResultMediaContext } from "./resultMedia.js";
import { createMobileHarnessFleetRepository } from "./nativeHarnessFleetRepository.js";

type MobileMeshView = BrowserMeshSnapshot & {
  selectedDeviceId?: string;
  messages: BrowserChatMessage[];
  enrolledHostDeviceId?: string;
  enrolledHarnessHostOnline?: boolean;
  enrollmentStatus: "unenrolled" | "enrolling" | "enrolled" | "error";
  connectionMessage?: string;
  approvals: MobilePendingApproval[];
  workspace?: ConversationWorkspaceClientSnapshot;
  workspaceStatus: "syncing" | "current" | "offline" | "error";
  harnessFleet: HarnessFleetProjection;
  selectedHarnessId?: string;
  harnessPendingActions: string[];
  hostModelCatalog?: DeviceModelCatalog;
  screenFrame?: AgentScreenFrame;
  /** Browser warm history after host sync (cached turns show until this arrives). */
  warmTranscript?: ReplicatedTranscript;
};

export function acceptsAgentScreenFrame(
  frame: AgentScreenFrame,
  senderDeviceId: string,
  enrolledHostDeviceId: string | undefined,
  activeConversationId: string | undefined,
): boolean {
  return Boolean(enrolledHostDeviceId)
    && senderDeviceId === enrolledHostDeviceId
    && frame.conversationId === activeConversationId;
}

type PendingEnrollment = {
  hostDeviceId: string;
  requestId: string;
  pinnedHostSigningPublicKey?: JsonWebKey;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  /** A background re-confirmation that any explicit enrollment supersedes. */
  quiet?: boolean;
};

type PendingHarnessCommand = {
  resolve(result: HarnessResultEnvelope): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
  roleRoute?: { harnessId: string; authorityEpoch: string };
};

/** A host's result envelope for a failed command; a `HarnessRpcError` so role failover can classify it. */
export class MobileHarnessCommandError extends HarnessRpcError {
  declare readonly result: HarnessResultEnvelope;

  constructor(message: string, result: HarnessResultEnvelope) {
    super(message, result);
    this.name = "MobileHarnessCommandError";
  }
}

const DEVICE_ENROLLMENT_REACHABILITY_TIMEOUT_MS = 45_000;
const WORKSPACE_OUTBOX_RETRY_MS = 10_000;
const HARNESS_OUTBOX_RETRY_MS = 10_000;

export interface MobileBrowserMeshConfig {
  useSdkDeviceIdentity?: boolean;
  apiKey: string;
  principalId: string;
  auth: AssistantOpenRtcAuth;
  deviceId: string;
  displayName: string;
  runtime?: OpenRtcControlPlaneRuntime;
  clientFactory?: OpenRtcClientFactory;
  deviceEnrollmentPersistence?: MobileDeviceEnrollmentPersistence;
  replication?: HistoryReplication;
  /** Native replicated history; the store is opened after enrollment. */
  replicatedHistory?: { invoke: NativeReplicaInvoke };
  /** Where files from the computers are saved. The app itself saves through Rust. */
  fileStore?: FileStore;
  e2eRole?: "primary" | "secondary";
  e2ePhase?: "initial" | "catchup";
  /**
   * Run the native E2E conformance probe. Only the native E2E harness opts in,
   * through its runtime config. An E2E-instrumented build on a real account
   * (the physical-device debug build) must never create probe conversations.
   */
}

export interface BrowserChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  deviceId?: string;
  ok?: boolean;
}

export interface MobilePendingApproval {
  permissionRequestId: string;
  approvalSubjectDigest: string;
  title: string;
  description: string;
  command?: string | null;
  allowSession?: boolean;
  allowAlways?: boolean;
  hostDeviceId: string;
  conversationId?: string;
  runId: string;
  requestedAt?: string;
  options: Array<"allow_once" | "allow_always" | "deny_once" | "deny_always" | "cancel">;
}

export class MobileBrowserMeshChat {
  private readonly plane: ReturnType<typeof createAssistantBrowserOpenRtcControlPlane>;
  private readonly messages: BrowserChatMessage[] = [];
  private selectedDeviceId?: string;
  private readonly decidedApprovalIds = new Set<string>();
  private readonly deviceEnrollmentPersistence: MobileDeviceEnrollmentPersistence;
  private readonly accountId: string;
  private readonly displayName: string;
  private deviceIdentity?: DeviceSigningIdentity;
  /** The signed enrollment with the account's other computers, as desktops run it. */
  private otherComputers?: DeviceEnrollmentExchange;
  private readonly enrollingComputers = new Set<string>();
  private enrolledHost?: EnrolledHost;
  private enrollmentStatus: MobileMeshView["enrollmentStatus"] = "unenrolled";
  private connectionMessage?: string;
  private startupFailure?: string;
  private replication?: HistoryReplication;
  private readonly replicatedHistoryConfig?: { invoke: NativeReplicaInvoke };
  private history?: MobileHistoryReplication;
  private warmTranscript?: ReplicatedTranscript;
  /** Browser-only: sends prompts to the computer without a local replica. */
  private controllerTurns?: ControllerTurns;
  /** Prompts this browser sent whose reply is not in the computer's log yet. */
  private readonly sentRunIds = new Set<string>();
  private warmHistoryStale = false;
  private warmHistorySyncPromise?: Promise<void>;
  private workspaceController?: ConversationWorkspaceController;
  private readonly messageSpeech: MessageSpeechReceiver;
  private readonly resultReports: MobileResultReports;
  private readonly resultMedia: MobileResultMedia;
  /** Brings files from the enrolled computers. Absent where the app cannot save one. */
  readonly files?: DeviceFiles;
  readonly loadToolResultImage = (image: ToolResultImage): Promise<string | null> => this.resultMedia.load(image);
  private screenFrame?: AgentScreenFrame;
  private workspaceUnsubscribe?: () => void;
  private workspaceStatus: MobileMeshView["workspaceStatus"] = "offline";
  /** The computer answered that the user revoked this phone, and has not accepted it since. */
  private hostAccessRevoked = false;
  private workspaceHostWasOnline = false;
  private workspaceRouteRevision = -1;
  private workspaceIntentToHydrate?: MobileConversationWorkspaceIntent;
  private workspacePersistenceTimer?: ReturnType<typeof setTimeout>;
  private workspacePersistenceChain: Promise<void> = Promise.resolve();
  private workspaceSyncPromise?: Promise<void>;
  private hostSigningRecoveryLastAttemptAt = 0;
  private lastPersistedWorkspaceIntent?: string;
  private harnessFleet: HarnessFleetProjection = structuredClone(EMPTY_HARNESS_FLEET_PROJECTION);
  private selectedHarnessId?: string;
  private hostCatalog?: { hostDeviceId: string; catalog: DeviceModelCatalog };
  private readonly harnessDelivery: HarnessDeliveryRepository;
  private readonly durableHarnessFleet = createMobileHarnessFleetRepository();
  private readonly harnessCommandActions = new Map<string, HarnessCommand["action"]>();
  /** The host each in-flight command was sent to; a reply is only trusted from that host. */
  private readonly harnessCommandTargets = new Map<string, string>();
  private readonly pendingHarnessCommands = new Map<string, PendingHarnessCommand>();
  private e2eHarnessMigrationStarted = false;
  private readonly e2eConvergedMigrationIds = new Set<string>();

  updateAuth(auth: AssistantOpenRtcAuth, principalId: string): Promise<void> {
    return this.plane.updateAuth(auth, principalId);
  }
  private pendingEnrollment?: PendingEnrollment;
  /** The enrollment under way, from before its request exists. Only this one may change what the phone shows. */
  private enrollmentAttempt?: { hostDeviceId: string; quiet: boolean; done: Promise<void> };
  private hostSwitchInProgress = false;
  private activeVoiceCallId?: string;
  private voiceCallPartialListener?: (callId: string, text: string) => void;
  private preferredHostCheckRevision = 0;
  private listeners = new Set<() => void>();
  private unsubscribeSnapshot?: () => void;
  private cachedView?: MobileMeshView;
  private readonly e2eRole: "primary" | "secondary";
  private startPromise?: Promise<void>;
  private started = false;
  private lifecycleVersion = 0;
  private outboxInterval?: ReturnType<typeof setInterval>;
  private harnessFlushPromise?: Promise<void>;
  private e2eHarnessTaskStarted = false;
  private e2eHarnessRaceStarted = false;
  private e2eHarnessRaceExpectedRevision?: number;
  private e2eHarnessRaceJobId?: string;
  private e2eHarnessRaceConverged = false;
  private localDeviceId: string;
  private readonly useSdkDeviceIdentity: boolean;
  get deviceId(): string { return this.localDeviceId; }
  readonly runtime: OpenRtcControlPlaneRuntime;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  readonly getSnapshot = (): MobileMeshView => this.view();

  constructor(config: MobileBrowserMeshConfig) {
    this.replication = config.replication;
    this.replicatedHistoryConfig = config.replicatedHistory;
    this.harnessDelivery = this.durableHarnessFleet ?? new InMemoryHarnessDeliveryRepository();
    this.localDeviceId = config.deviceId;
    this.useSdkDeviceIdentity = config.useSdkDeviceIdentity ?? false;
    this.runtime = config.runtime ?? "auto";
    this.e2eRole = config.e2eRole ?? "primary";
    this.accountId = config.principalId;
    this.displayName = config.displayName;
    this.messageSpeech = new MessageSpeechReceiver((id, model, speed, range) => this.messageSpeechContext(id, model, speed, range),
      request => {
        if (!this.workspaceController) return Promise.reject(new Error("Connect to your computer to play speech."));
        return this.workspaceController.requestMessageSpeech(request);
      }, request => this.workspaceController?.cancelMessageSpeech(request) ?? Promise.resolve());
    this.resultReports = new MobileResultReports((report) => this.resultReportContext(report), async (request) => {
      if (!this.workspaceController) throw new Error("Conversation host is unavailable.");
      await this.workspaceController.requestMarkdownReport(request);
    });
    this.resultMedia = new MobileResultMedia(
      hasNativeMobileConversationWorkspaceStore() ? nativeResultMediaStorage : browserResultMediaStorage,
      (image) => this.resultImageContext(image),
      (request) => {
        if (!this.workspaceController) return Promise.reject(new Error("Conversation sync is not ready."));
        return this.workspaceController.requestToolResultImage(request);
      },
    );
    const fileStore = config.fileStore ?? (isNativeShell()
      ? nativeFileStore(invoke, { receive: "assistant_mobile_files_receive", write: "assistant_mobile_files_write" }) : undefined);
    if (fileStore) this.files = new DeviceFiles({ link: () => this.plane, identity: () => this.deviceIdentity, store: fileStore });
    this.deviceEnrollmentPersistence = config.deviceEnrollmentPersistence
      ?? nativeAwareMobileDeviceEnrollmentPersistence();
    this.plane = createAssistantBrowserOpenRtcControlPlane({
      ...config,
      deviceRole: "client",
      initializeDeviceId: config.useSdkDeviceIdentity ? async (openRtcDeviceId) => {
        // OpenRTC's persistent installation id is the device id.
        const deviceId = config.deviceId || openRtcDeviceId;
        const savedIdentity = await this.deviceEnrollmentPersistence.loadIdentity();
        if (savedIdentity && savedIdentity.deviceId !== deviceId) {
          await this.deviceEnrollmentPersistence.clearHost();
          await this.deviceEnrollmentPersistence.storeIdentity(await createDeviceSigningIdentity(deviceId));
          // Startup opened the saved history under the old identity; it belongs to no device now.
          this.enrolledHost = undefined;
          this.enrollmentStatus = "unenrolled";
          this.history = undefined;
          this.historyView = undefined;
          this.replication = undefined;
        }
        this.deviceIdentity = await loadOrCreateClientDeviceIdentity(
          deviceId,
          this.deviceEnrollmentPersistence,
        );
        this.localDeviceId = deviceId;
        return deviceId;
      } : undefined,
      ...(this.files ? { files: this.files } : {}),
      enableMessageSpeech: true,
      createMessageSpeechSink: (binding, sender) => this.messageSpeech.createSink(binding, sender),
      enableResultReports: true,
      createResultReportSink: (binding, senderDeviceId) => this.resultReports.createSink(binding, senderDeviceId),
      enableToolResultImages: true,
      createToolResultImageSink: (binding, senderDeviceId) => this.resultMedia.createSink(binding, senderDeviceId),
      capabilities: [
        createBrowserCapability({
          id: "assistant.mobile.presence",
          label: "Mobile companion presence",
          kind: "client",
          permissions: ["read"],
          source: "mobile",
        }),
      ],
      lookupEnrolledOpenRtcPeer: (deviceId) => {
        const host = this.enrolledHost;
        return host?.hostDeviceId === deviceId ? host.openRtcDeviceId : undefined;
      },
      onConversationMessage: (message, openRtcSenderDeviceId) =>
        this.receiveConversationMessage(message, openRtcSenderDeviceId),
      onHarnessMessage: (message) => this.receiveHarnessMessage(message),
      onAgentScreenFrame: (frame, senderDeviceId) => this.receiveAgentScreenFrame(frame, senderDeviceId),
      onCallSpeechFrame: (frame, senderDeviceId) => this.messageSpeech.acceptCallFrame(frame, senderDeviceId),
      onTrace: (event) => {
        const activeRuntimeDevices = event.runtimeDevices?.filter((device) =>
          device.online !== false && device.presenceStatus !== "offline"
        );
        emitDeviceDebugEvent("conversation-trace", {
          traceKind: event.kind,
          deviceId: this.deviceId,
          peerDeviceId: event.peerDeviceId ?? undefined,
          conversationType: event.conversationType,
          errorCode: event.coordinationFailure?.code
            ?? ("error" in event && event.error ? deviceDebugErrorCode(event.error) : undefined),
          diagnosticTerms: "error" in event && event.error ? deviceDebugErrorTerms(event.error) : undefined,
          ...(event.coordinationFailure ? {
            stage: event.coordinationFailure.stage,
            httpStatus: event.coordinationFailure.httpStatus === undefined ? undefined : String(event.coordinationFailure.httpStatus),
            reason: event.coordinationFailure.reason,
            attempt: `${event.coordinationFailure.attempt}:${event.coordinationFailure.maxAttempts}`,
            terminal: String(event.coordinationFailure.terminal),
          } : {}),
          runtimeDeviceIds: activeRuntimeDevices
            ?.map((device) => device.deviceId)
            .join(","),
          runtimeConversationHostIds: activeRuntimeDevices
            ?.filter((device) => device.assistantCapabilityIds.includes("assistant.conversation.v1"))
            .map((device) => device.assistantDeviceId ?? device.deviceId)
            .join(","),
          runtimeRouteStates: activeRuntimeDevices
            ?.filter((device) => device.assistantCapabilityIds.includes("assistant.conversation.v1"))
            .map((device) => [device.connectionStatus, device.readinessState, device.settledReady, device.connectable, device.projectedReady].join(":"))
            .join(","),
          runtimeRoutePeerIds: activeRuntimeDevices
            ?.filter((device) => device.assistantCapabilityIds.includes("assistant.conversation.v1"))
            .map((device) => device.peerId ?? "none")
            .join(","),
        });
        if (isE2eEnabled()) {
          emitE2eEvent("control-plane-trace", { traceKind: event.kind, trace: event });
        }
      },
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    listener();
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
    this.startupFailure = undefined;
    const version = this.lifecycleVersion;
    const start = (async () => {
      const storedHost = await this.deviceEnrollmentPersistence.loadHost();
      this.enrolledHost = storedHost?.accountId === this.accountId ? storedHost : undefined;
      if (storedHost && !this.enrolledHost) {
        await this.deviceEnrollmentPersistence.clearHost();
      }
      this.enrollmentStatus = this.enrolledHost ? "enrolled" : "unenrolled";
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-enrolled-host-loaded" });
      if (!this.useSdkDeviceIdentity) {
        this.deviceIdentity = await loadOrCreateClientDeviceIdentity(
          this.deviceId,
          this.deviceEnrollmentPersistence,
        );
      } else {
        // OpenRTC confirms the device id once it starts. The identity saved last launch opens
        // this phone's history now, so the transcript does not wait for the network.
        this.deviceIdentity ??= await this.deviceEnrollmentPersistence.loadIdentity() ?? undefined;
      }
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-device-identity-ready" });
      await initializeMobileConversationStore();
      await this.durableHarnessFleet?.initialize();
      if (this.enrolledHost?.harnessAuthorityEpoch) {
        const projection = await this.durableHarnessFleet?.loadProjection(
          this.enrolledHost.hostDeviceId,
          this.enrolledHost.harnessAuthorityEpoch,
        );
        if (projection) {
          this.harnessFleet = projection;
          this.selectedHarnessId = Object.keys(projection.harnesses)[0];
        }
      }
      if (this.enrolledHost?.hostEpoch) {
        this.workspaceIntentToHydrate = (await loadMobileConversationWorkspaceState(
          this.enrolledHost.hostDeviceId, this.enrolledHost.hostEpoch))?.intent;
      }
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-conversation-store-ready" });
      // The phone's own replicated log already holds the latest history it synced. Open it before
      // OpenRTC connects, so the transcript shows at launch rather than once the host answers.
      await this.ensureReplicatedHistory();
      if (this.history && this.configureWorkspaceController()) this.notify();
      if (version !== this.lifecycleVersion) return;
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-plane-starting" });
      await this.plane.start();
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-plane-started" });
      if (version !== this.lifecycleVersion) {
        return;
      }
      this.unsubscribeSnapshot?.();
      this.unsubscribeSnapshot = this.plane.subscribe(() => {
        this.applyPlaneSnapshot(this.plane.getSnapshot());
      });
      this.applyPlaneSnapshot(this.plane.getSnapshot());
      // iOS and Android may end a backgrounded app without stopping it, so a draft still on its
      // save timer is written as soon as the page is hidden.
      for (const event of ["input", "pointerdown", "keydown", "wheel"]) globalThis.window?.addEventListener(event, this.signalActivity, { capture: true });
      globalThis.window?.addEventListener("pagehide", this.flushPendingWorkspaceIntent);
      globalThis.document?.addEventListener("visibilitychange", this.flushWhenHidden);
      this.outboxInterval = setInterval(() => {
        void this.flushHarnessOutbox().catch(() => undefined);
        void this.flushDueOutbox().catch((error) => {
          const routeUnavailable = isConversationRouteUnavailable(error);
          this.workspaceStatus = routeUnavailable ? "offline" : "error";
          this.connectionMessage = routeUnavailable
            ? "Changes are saved on this device and will send when your computer is on."
            : "Queued conversation delivery failed. It will retry when your computer reconnects.";
          emitDeviceDebugEvent("outbox-dispatch-failed", {
            deviceId: this.deviceId,
            targetDeviceId: this.enrolledHost?.hostDeviceId,
            errorCode: deviceDebugErrorCode(error),
          });
          this.notify();
        });
      }, 2_000);
      await this.flushHarnessOutbox().catch(() => undefined);
      this.started = true;
      await this.ensureReplicatedHistory();
      if (this.configureWorkspaceController()) {
        // A host already online at launch never "comes online" later, so
        // re-confirm the saved enrollment here as well.
        const host = this.enrolledHost;
        if (host && enrolledConversationHosts(this.plane.getSnapshot(), host.hostDeviceId)
          .some((device) => device.deviceId === host.hostDeviceId)) {
          void this.enrollWithHost(host.hostDeviceId, { refresh: true }).catch(() => undefined);
        }
        await this.synchronizeWorkspace();
      }
      emitDeviceDebugEvent("mesh-started", { deviceId: this.deviceId, enrollmentStatus: this.enrollmentStatus });
    })();
    this.startPromise = start;
    try {
      await start;
    } catch (error) {
      const startStage = deviceDebugErrorCode(error);
      const cause = error && typeof error === "object" && "cause" in error
        ? error.cause
        : error;
      const causeCode = deviceDebugErrorCode(cause);
      const diagnosticTerms = deviceDebugErrorTerms(cause);
      const classified = startStage.startsWith("openrtc-start-")
        ? `${startStage}/${causeCode}`
        : causeCode;
      this.startupFailure = openRtcStartupFailureMessage(error)
        ?? (causeCode === "browser-runtime-import" || causeCode === "native-wasm-guard" || causeCode === "browser-auth-host-missing"
          ? "Secure device access could not start because the browser OpenRTC runtime failed to load."
          : causeCode === "native-ipc-unavailable" || causeCode === "native-runtime"
            ? "Secure device access could not start in this browser. The web controller needs the WASM runtime, not the desktop bridge."
            : causeCode === "assertion-mint" || causeCode === "firebase-functions"
              ? "Secure device access could not start while minting your device assertion. Sign out, sign in again, then retry."
              : `Secure device access could not start (${classified}${diagnosticTerms !== "unclassified" ? `: ${diagnosticTerms}` : ""}).`);
      this.connectionMessage = this.startupFailure;
      // Always leave a DevTools breadcrumb on web; native uses the device-debug command.
      console.warn("Assistant device startup failed", JSON.stringify({
        stage: startStage,
        errorCode: causeCode,
        diagnosticTerms,
      }));
      emitDeviceDebugEvent("mesh-start-failed", {
        deviceId: this.deviceId,
        traceKind: startStage,
        errorCode: causeCode,
        diagnosticTerms,
      });
      this.started = false;
      this.unsubscribeSnapshot?.();
      this.unsubscribeSnapshot = undefined;
      await this.plane.stop().catch(() => undefined);
      this.selectedDeviceId = undefined;
      this.notify();
      throw error;
    } finally {
      if (this.startPromise === start) {
        this.startPromise = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    this.lifecycleVersion += 1;
    this.messageSpeech.close();
    this.resultReports.close();
    this.resultMedia.close();
    this.workspaceController?.cancelPendingResultRequests();
    await this.startPromise?.catch(() => undefined);
    this.started = false;
    if (this.outboxInterval) clearInterval(this.outboxInterval);
    this.outboxInterval = undefined;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = undefined;
    this.workspaceUnsubscribe?.();
    this.workspaceUnsubscribe = undefined;
    for (const event of ["input", "pointerdown", "keydown", "wheel"]) globalThis.window?.removeEventListener(event, this.signalActivity, { capture: true });
    globalThis.window?.removeEventListener("pagehide", this.flushPendingWorkspaceIntent);
    globalThis.document?.removeEventListener("visibilitychange", this.flushWhenHidden);
    if (this.workspacePersistenceTimer) clearTimeout(this.workspacePersistenceTimer);
    this.workspacePersistenceTimer = undefined;
    this.persistWorkspaceIntent();
    await this.workspacePersistenceChain.catch(() => undefined);
    this.workspaceController = undefined;
    this.workspaceStatus = "offline";
    this.workspaceRouteRevision = -1;
    this.clearAgentScreenFrame();
    this.lastPersistedWorkspaceIntent = undefined;
    await this.plane.stop();
    this.controllerTurns?.close();
    this.controllerTurns = undefined;
    this.sentRunIds.clear();
    this.otherComputers?.close();
    this.otherComputers = undefined;
    if (this.pendingEnrollment) {
      clearTimeout(this.pendingEnrollment.timeout);
      this.pendingEnrollment.reject(new Error("Device enrollment stopped."));
      this.pendingEnrollment = undefined;
    }
    this.enrollmentAttempt = undefined;
    for (const [commandId, pending] of this.pendingHarnessCommands) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Hermes task management stopped."));
      this.pendingHarnessCommands.delete(commandId);
    }
    this.selectedDeviceId = undefined;
    this.activeVoiceCallId = undefined;
    this.preferredHostCheckRevision += 1;
    this.hostCatalog = undefined;
    this.notify();
  }

  selectDevice(deviceId: string): void {
    if (!allSelectableConversationHosts(this.plane.getSnapshot()).some((device) => device.deviceId === deviceId)) return;
    if (this.enrolledHost?.hostDeviceId !== deviceId) {
      void this.switchConversationHost(deviceId).catch(() => undefined);
      return;
    }
    this.selectedDeviceId = deviceId;
    this.notify();
  }

  /** A background enrollment refresh never blocks an explicit enrollment or host switch. */
  private cancelQuietEnrollmentRefresh(): void {
    if (this.enrollmentAttempt?.quiet) this.enrollmentAttempt = undefined;
    const pending = this.pendingEnrollment;
    if (!pending?.quiet) return;
    clearTimeout(pending.timeout);
    this.pendingEnrollment = undefined;
    pending.reject(new Error("Device enrollment refresh was superseded."));
  }

  private async switchConversationHost(hostDeviceId: string): Promise<void> {
    this.cancelQuietEnrollmentRefresh();
    if (this.hostSwitchInProgress || this.pendingEnrollment) return;
    // An enrollment still waiting to reach its computer gives way to the switch.
    this.enrollmentAttempt = undefined;
    this.hostSwitchInProgress = true;
    try {
      const outgoingController = this.workspaceController;
      const outgoingHost = this.enrolledHost;
      if (!hasMobileConversationWorkspaceStore() && outgoingController) {
        const intent = outgoingController.store.intentSnapshot();
        if (intent.outbox.length || Object.values(intent.drafts).some((draft) => draft.trim())) {
          throw new Error("Send or discard local drafts and queued messages before changing hosts on this browser.");
        }
      }
      if (this.workspacePersistenceTimer) clearTimeout(this.workspacePersistenceTimer);
      this.workspacePersistenceTimer = undefined;
      this.persistWorkspaceIntent();
      await this.workspacePersistenceChain;
      if (outgoingController && outgoingHost?.hostEpoch && hasMobileConversationWorkspaceStore()) {
        const saved = await saveMobileConversationWorkspaceIntent(
          outgoingHost.hostDeviceId,
          outgoingHost.hostEpoch,
          outgoingController.store.intentSnapshot(),
        );
        if (!saved?.stored) {
          throw new Error("Local conversation drafts could not be saved before changing hosts.");
        }
      }
      await this.workspaceSyncPromise?.catch(() => undefined);
      this.workspaceUnsubscribe?.();
      this.workspaceUnsubscribe = undefined;
      this.messageSpeech.close();
      this.resultReports.close();
      this.resultMedia.close();
      this.workspaceController?.cancelPendingResultRequests();
      this.workspaceController = undefined;
      this.clearAgentScreenFrame();
      this.workspaceIntentToHydrate = undefined;
      this.lastPersistedWorkspaceIntent = undefined;
      this.workspaceStatus = "offline";
      this.workspaceHostWasOnline = false;
      this.hostCatalog = undefined;
      this.harnessFleet = structuredClone(EMPTY_HARNESS_FLEET_PROJECTION);
      this.selectedHarnessId = undefined;
      this.harnessCommandActions.clear();
      for (const [commandId, pending] of this.pendingHarnessCommands) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Switched Assistant host before Hermes request completed."));
        this.pendingHarnessCommands.delete(commandId);
      }
      this.enrolledHost = undefined;
      await this.deviceEnrollmentPersistence.clearHost();
      this.enrollmentStatus = "unenrolled";
      this.selectedDeviceId = hostDeviceId;
      this.notify();
      await this.enrollWithHost(hostDeviceId);
    } catch (error) {
      this.enrollmentStatus = "error";
      this.connectionMessage = error instanceof Error ? error.message : String(error);
      this.notify();
      throw error;
    } finally {
      this.hostSwitchInProgress = false;
    }
  }

  selectHarness(harnessId: string): void {
    if (!this.harnessFleet.harnesses[harnessId]) return;
    this.selectedHarnessId = harnessId;
    this.notify();
  }

  async refreshHarnessFleet(awaitResult = false): Promise<void> {
    await this.sendHarnessCommand({ action: "fleet.list" }, awaitResult, this.enrolledHostHarnessId());
  }

  /**
   * Sends one profile or model command to the host that owns the profile (or to
   * a chosen host when creating one) and resolves with the host's result. A
   * stale `expectedProfileRevision` rejects with a `conflict` MobileHarnessCommandError.
   */
  async requestProfileCommand(
    target: { harnessId: string } | { hostDeviceId: string },
    input: Record<string, unknown> & { action: "profile.read" | "profile.create" | "profile.update" | "profile.delete" | "model.status" | "model.configure" },
  ): Promise<HarnessResultEnvelope> {
    const harnesses = Object.values(this.harnessFleet.harnesses);
    const owner = "harnessId" in target
      ? this.harnessFleet.harnesses[target.harnessId]
      : harnesses.find((harness) => harness.hostDeviceId === target.hostDeviceId && harness.profileId === "default")
        ?? harnesses.find((harness) => harness.hostDeviceId === target.hostDeviceId);
    if ("harnessId" in target && !owner) throw new Error("That profile is no longer available.");
    const hostDeviceId = owner?.hostDeviceId ?? ("hostDeviceId" in target ? target.hostDeviceId : undefined);
    if (!hostDeviceId) throw new Error("Choose a host first.");
    const result = await this.sendHarnessCommand(
      input, true, owner?.harnessId ?? createHarnessId(hostDeviceId, "default"), hostDeviceId,
    );
    if (!result) throw new Error("The host did not answer the profile request.");
    return result;
  }

  async hostModelStatus(): Promise<HarnessModelStatus> {
    const result = await this.sendHarnessCommand(
      { action: "model.status" }, true, this.enrolledHostHarnessId(),
    );
    return harnessModelStatusSchema.parse(result?.payload);
  }

  async hostModelCatalog(): Promise<DeviceModelCatalog> {
    const hostDeviceId = this.enrolledHost?.hostDeviceId;
    if (!hostDeviceId) throw new Error("Connect this device to a Hermes host first.");
    let catalog: DeviceModelCatalog;
    try {
      const result = await this.sendHarnessCommand(
        { action: "model.catalog" }, true, this.enrolledHostHarnessId(),
      );
      catalog = deviceModelCatalogSchema.parse(result?.payload);
    } catch (error) {
      if (
        error instanceof MobileHarnessCommandError
        && /does not expose a model catalog|unknown action|unsupported/iu.test(error.message)
      ) {
        catalog = catalogFromLegacyModelStatus(hostDeviceId, await this.hostModelStatus());
      } else {
        throw error;
      }
    }
    if (this.enrolledHost?.hostDeviceId === hostDeviceId) {
      this.hostCatalog = { hostDeviceId, catalog };
      this.notify();
    }
    return catalog;
  }

  async executeProfileRoleOnHost(
    input: Omit<RoleExecutionCallInput, "model"> & { model?: RoleExecutionCallInput["model"] },
  ): Promise<RoleExecuteResult> {
    if (this.enrolledHost?.hostDeviceId !== input.deviceId) {
      throw new Error("Role execution requires the enrolled Hermes host.");
    }
    const result = await this.sendHarnessCommand({
      action: "role.execute",
      profileId: input.profileId,
      prompt: input.prompt,
      ...(input.model ? { modelOverride: input.model } : {}),
    }, true, createHarnessId(input.deviceId, input.profileId), input.deviceId);
    const executed = roleExecuteResultSchema.parse(result?.payload);
    if (executed.hostDeviceId !== input.deviceId || executed.profileId !== input.profileId) {
      throw new Error("Hermes returned a reply for another profile or device.");
    }
    return executed;
  }

  async configureHostModel(provider: string, model: string): Promise<HarnessModelStatus> {
    const current = await this.hostModelStatus();
    if (!current.profileRevision) throw new Error("Update the host to change profile models.");
    const connectionId = current.provider === provider ? current.selection?.connectionId ?? provider : provider;
    const result = await this.sendHarnessCommand(
      { action: "model.configure", connectionId, model, expectedProfileRevision: current.profileRevision }, true, this.enrolledHostHarnessId(),
    );
    const status = harnessModelStatusSchema.parse(result?.payload);
    await this.refreshHarnessFleet().catch(() => undefined);
    return status;
  }

  async refreshHarnessTasks(): Promise<void> {
    await this.sendHarnessCommand({ action: "jobs.list", afterCursor: this.harnessFleet.cursor });
  }

  async createHarnessTask(input: { name: string; prompt: string; schedule: string; timezone?: string }): Promise<void> {
    await this.sendHarnessCommand({
      action: "jobs.create",
      draftId: `draft-${crypto.randomUUID()}`,
      name: input.name,
      prompt: input.prompt,
      schedule: { kind: "cron", expression: input.schedule, timezone: input.timezone },
      enabled: true,
    });
  }

  async pauseHarnessTask(jobId: string, revision: number): Promise<void> {
    await this.sendHarnessCommand({ action: "jobs.pause", jobId, expectedRevision: revision });
  }

  async resumeHarnessTask(jobId: string, revision: number): Promise<void> {
    await this.sendHarnessCommand({ action: "jobs.resume", jobId, expectedRevision: revision });
  }

  async runHarnessTask(jobId: string, revision: number): Promise<void> {
    await this.sendHarnessCommand({ action: "jobs.run", jobId, expectedRevision: revision });
  }

  async updateHarnessTask(
    jobId: string,
    revision: number,
    patch: { name?: string; prompt?: string; schedule?: string; timezone?: string; enabled?: boolean },
  ): Promise<void> {
    await this.sendHarnessCommand({
      action: "jobs.update",
      jobId,
      expectedRevision: revision,
      patch: {
        name: patch.name,
        prompt: patch.prompt,
        schedule: patch.schedule
          ? { kind: "cron", expression: patch.schedule, timezone: patch.timezone }
          : undefined,
        enabled: patch.enabled,
      },
    }, true);
  }

  async deleteHarnessTask(jobId: string, revision: number): Promise<void> {
    await this.sendHarnessCommand({ action: "jobs.delete", jobId, expectedRevision: revision }, true);
  }

  async migrateHarnessTask(jobId: string, revision: number, targetHarnessId: string): Promise<void> {
    const target = this.harnessFleet.harnesses[targetHarnessId];
    if (!target) throw new Error("Select an available Hermes migration target.");
    await this.sendHarnessCommand({
      action: "jobs.migrate",
      migrationId: `migration-${crypto.randomUUID()}`,
      jobId,
      expectedRevision: revision,
      targetHarnessId: target.harnessId,
      targetHostDeviceId: target.hostDeviceId,
      targetProfileId: target.profileId,
      targetAuthorityEpoch: target.authorityEpoch,
    });
  }

  view(): MobileMeshView {
    if (!this.cachedView) {
      const workspace = this.workspaceController?.getViewSnapshot();
      this.cachedView = {
        ...this.plane.getSnapshot(),
        selectedDeviceId: this.selectedDeviceId,
        messages: [...this.messages],
        enrolledHostDeviceId: this.enrolledHost?.hostDeviceId,
        enrolledHarnessHostOnline: this.enrolledHarnessHostOnline(),
        enrollmentStatus: this.enrollmentStatus,
        connectionMessage: this.startupFailure ?? this.connectionMessage,
        approvals: this.pendingApprovals(workspace),
        workspace,
        workspaceStatus: this.effectiveWorkspaceStatus(),
        screenFrame: this.screenFrame,
        harnessFleet: structuredClone(this.harnessFleet),
        selectedHarnessId: this.selectedHarnessId,
        harnessPendingActions: [...this.harnessCommandActions.values()],
        hostModelCatalog: this.hostCatalog && this.enrolledHost
          && this.hostCatalog.hostDeviceId === this.enrolledHost.hostDeviceId
          ? this.hostCatalog.catalog
          : undefined,
        warmTranscript: this.warmTranscript,
      };
    }
    return this.cachedView;
  }

  private invalidateView(): void {
    const workspace = this.workspaceController?.getViewSnapshot();
    this.cachedView = {
      ...this.plane.getSnapshot(),
      selectedDeviceId: this.selectedDeviceId,
      messages: [...this.messages],
      enrolledHostDeviceId: this.enrolledHost?.hostDeviceId,
      enrolledHarnessHostOnline: this.enrolledHarnessHostOnline(),
      enrollmentStatus: this.enrollmentStatus,
      connectionMessage: this.startupFailure ?? this.connectionMessage,
      approvals: this.pendingApprovals(workspace),
      workspace,
      workspaceStatus: this.effectiveWorkspaceStatus(),
      screenFrame: this.screenFrame,
      harnessFleet: structuredClone(this.harnessFleet),
      selectedHarnessId: this.selectedHarnessId,
      harnessPendingActions: [...this.harnessCommandActions.values()],
      hostModelCatalog: this.hostCatalog && this.enrolledHost
        && this.hostCatalog.hostDeviceId === this.enrolledHost.hostDeviceId
        ? this.hostCatalog.catalog
        : undefined,
      warmTranscript: this.warmTranscript,
    };
  }

  private pendingApprovals(
    workspace = this.workspaceController?.getViewSnapshot(),
  ): MobilePendingApproval[] {
    const pending = new Map<string, MobilePendingApproval>();
    const decidedApprovalIds = new Set(this.decidedApprovalIds);
    for (const record of workspace?.outbox ?? []) {
      if (record.envelope.payload.kind === "decide_approval") {
        decidedApprovalIds.add(record.envelope.payload.permissionRequestId);
      }
    }
    const hostDeviceId = this.enrolledHost?.hostDeviceId;
    if (hostDeviceId && workspace) {
      for (const projection of Object.values(workspace.projections)) {
        for (const approval of projection.approvals) {
          if (
            approval.status !== "pending"
            || !projection.runs.some((run) => run.runId === approval.runId && run.state === "running")
            || decidedApprovalIds.has(approval.permissionRequestId)
          ) {
            continue;
          }
          pending.set(approval.permissionRequestId, {
            permissionRequestId: approval.permissionRequestId,
            approvalSubjectDigest: approval.approvalSubjectDigest,
            title: approval.title,
            description: approval.description,
            command: approval.command,
            allowSession: approval.allowSession,
            allowAlways: approval.allowAlways,
            hostDeviceId,
            conversationId: approval.conversationId,
            runId: approval.runId,
            requestedAt: approval.requestedAt,
            options: [
              "allow_once",
              "allow_always",
              "deny_once",
              "deny_always",
              "cancel",
            ],
          });
        }
      }
    }
    return [...pending.values()].sort((left, right) =>
      (left.requestedAt ?? "").localeCompare(right.requestedAt ?? "")
      || left.permissionRequestId.localeCompare(right.permissionRequestId)
    );
  }

  /**
   * Signing in to the account is the authorization: the host approves every
   * signed-in device of the account. `refresh` re-confirms an existing
   * enrollment each time the host comes online, so a host that reset its
   * pairings or authority epoch re-admits this device without user action.
   */
  async enrollWithHost(hostDeviceId: string, options: { refresh?: boolean } = {}): Promise<void> {
    const identity = this.deviceIdentity;
    if (!identity) throw new Error("Device signing identity is not ready.");
    if (!options.refresh && this.enrolledHost?.hostDeviceId === hostDeviceId && this.workspaceController) return;
    if (this.enrolledHost && this.enrolledHost.hostDeviceId !== hostDeviceId) {
      throw new Error("A different Assistant host is already selected for this account.");
    }
    const quiet = Boolean(options.refresh && this.enrolledHost?.hostDeviceId === hostDeviceId && this.workspaceController);
    if (!quiet) this.cancelQuietEnrollmentRefresh();
    if (this.pendingEnrollment) return;
    // Several snapshots arrive while the first enrollment still waits to reach the
    // computer. A second request would orphan the first one's answer and timer.
    const running = this.enrollmentAttempt;
    if (running && (quiet || running.hostDeviceId === hostDeviceId)) return running.done;
    const attempt = { hostDeviceId, quiet, done: Promise.resolve() };
    this.enrollmentAttempt = attempt;
    attempt.done = this.runEnrollment(attempt, identity).finally(() => {
      if (this.enrollmentAttempt === attempt) this.enrollmentAttempt = undefined;
    });
    return attempt.done;
  }

  private async runEnrollment(attempt: { hostDeviceId: string; quiet: boolean }, identity: DeviceSigningIdentity): Promise<void> {
    const { hostDeviceId, quiet } = attempt;
    const requireCurrent = () => {
      if (this.enrollmentAttempt !== attempt) throw new Error("Device enrollment was superseded.");
    };
    if (!quiet) {
      this.enrollmentStatus = "enrolling";
      this.connectionMessage = "Connecting to your Assistant…";
      this.notify();
    }
    try {
      await this.plane.waitForConversationTarget(
        hostDeviceId,
        DEVICE_ENROLLMENT_REACHABILITY_TIMEOUT_MS,
      );
      // A result names only its computer, so one exchange with it is in flight at a time.
      await this.otherComputers?.running(hostDeviceId)?.catch(() => undefined);
      const { requestId, request } = await createClientDeviceEnrollmentRequest(
        hostDeviceId,
        identity,
      );
      requireCurrent();
      let pending!: PendingEnrollment;
      const completion = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (this.pendingEnrollment === pending) this.pendingEnrollment = undefined;
          // A background refresh failing leaves the working enrollment alone.
          reject(new Error(quiet
            ? "The Assistant host did not confirm device enrollment."
            : "The Assistant host did not finish secure device enrollment."));
        }, 30_000);
        pending = {
          hostDeviceId,
          requestId,
          pinnedHostSigningPublicKey: this.enrolledHost?.hostSigningPublicKey,
          resolve,
          reject,
          timeout,
          quiet,
        };
        this.pendingEnrollment = pending;
      });
      try {
        await this.plane.sendConversationDeviceEnrollmentRequest(request);
        emitDeviceDebugEvent("conversation-trace", { traceKind: "device-enrollment-request-sent", deviceId: this.deviceId, targetDeviceId: hostDeviceId });
      } catch (error) {
        clearTimeout(pending.timeout);
        if (this.pendingEnrollment === pending) this.pendingEnrollment = undefined;
        throw error;
      }
      await completion;
    } catch (error) {
      if (!quiet && this.enrollmentAttempt === attempt) {
        this.enrollmentStatus = "error";
        this.connectionMessage = error instanceof Error ? error.message : String(error);
      }
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "device-enrollment-failed",
        deviceId: this.deviceId,
        targetDeviceId: hostDeviceId,
        errorCode: deviceDebugErrorCode(error),
        diagnosticTerms: deviceDebugErrorTerms(error),
      });
      emitE2eEvent("device-enrollment-error", {
        app: "mobile",
        hostDeviceId,
        errorCode: deviceDebugErrorCode(error),
      });
      this.notify();
      throw error;
    }
  }

  async clearHostEnrollment(): Promise<void> {
    this.cancelQuietEnrollmentRefresh();
    await this.deviceEnrollmentPersistence.clearHost();
    this.enrolledHost = undefined;
    this.selectedDeviceId = undefined;
    this.enrollmentStatus = "unenrolled";
    this.connectionMessage = "Host access was cleared on this device.";
    this.workspaceUnsubscribe?.();
    this.workspaceUnsubscribe = undefined;
    this.messageSpeech.close();
    this.resultReports.close();
    this.resultMedia.close();
    this.workspaceController?.cancelPendingResultRequests();
    this.workspaceController = undefined;
    this.workspaceStatus = "offline";
    this.warmTranscript = undefined;
    this.warmHistorySyncPromise = undefined;
    this.controllerTurns?.close();
    this.controllerTurns = undefined;
    this.sentRunIds.clear();
    this.clearAgentScreenFrame();
    this.lastPersistedWorkspaceIntent = undefined;
    this.hostCatalog = undefined;
    this.harnessFleet = structuredClone(EMPTY_HARNESS_FLEET_PROJECTION);
    this.selectedHarnessId = undefined;
    this.harnessCommandActions.clear();
    for (const [commandId, pending] of this.pendingHarnessCommands) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Host enrollment cleared before Hermes request completed."));
      this.pendingHarnessCommands.delete(commandId);
    }
    this.notify();
  }

  /** Open the Assistant's main thread, once the log has been read. */
  /** Opens the Avatar thread once the phone's log lists it; false while it does not yet. */
  async openAssistantConversation(): Promise<boolean> {
    const conversationId = mainThreadId(DEFAULT_AGENT_ID);
    if (!this.requireWorkspaceController().getSnapshot().conversations.some(row => row.conversationId === conversationId)) return false;
    await this.selectConversation(conversationId);
    return true;
  }

  async selectConversation(conversationId: string): Promise<void> {
    if (this.workspaceController?.getViewSnapshot().activeConversationId !== conversationId) {
      if (!this.activeVoiceCallId) this.messageSpeech.close();
      this.resultReports.close();
      this.resultMedia.close();
      this.workspaceController?.cancelPendingResultRequests();
      this.clearAgentScreenFrame();
    }
    await this.requireWorkspaceController().selectConversation(conversationId);
    this.reconcilePreferredHost(this.plane.getSnapshot());
  }

  private receiveAgentScreenFrame(frame: AgentScreenFrame, senderDeviceId: string): void {
    const workspace = this.workspaceController?.getViewSnapshot();
    if (!acceptsAgentScreenFrame(
      frame, senderDeviceId, this.enrolledHost?.hostDeviceId, workspace?.activeConversationId,
    )) {
      return;
    }
    // The protected frame may outrun the durable run-upsert. Keep only this
    // active conversation's latest frame; the UI reveals it when the run
    // projection catches up and confirms the matching live run.
    this.clearAgentScreenFrame();
    this.screenFrame = frame;
    this.notify();
  }

  private clearAgentScreenFrame(): void {
    this.screenFrame = undefined;
  }

  setConversationDraft(conversationId: string, text: string): void {
    this.requireWorkspaceController().setDraft(conversationId, text);
  }

  async sendConversationPrompt(
    text: string,
    conversationId?: string,
  ): Promise<{ queued: boolean }> {
    const controller = this.requireWorkspaceController();
    const targetConversationId = conversationId ?? controller.getSnapshot().activeConversationId ?? mainThreadId(DEFAULT_AGENT_ID);
    if (!this.enrolledHost || !this.deviceIdentity || (!this.history && isNativeShell())) {
      throw new Error("This device has no history yet. Connect to your computer first.");
    }
    if (!this.history) {
      await this.sendControllerPrompt(text, targetConversationId, this.enrolledHost, this.deviceIdentity);
      this.clearSentDraft(controller, targetConversationId, text);
      return { queued: false };
    }
    // Every prompt becomes a replicated turn: sequenced through its executor when
    // the route is settled, otherwise written offline. An agent's turns
    // run on its preferred computer or the first reachable desktop in its model config.
    const profileId = targetConversationId.split(":task:")[0] ?? targetConversationId;
    const agent = await this.agentTemplate(profileId);
    const configs = await this.history.store.modelConfigs();
    const configId = profileModelConfigId(profileId, agent);
    const configRow = configId ? configs.find(row => row.kind === "model_config_put" && row.configId === configId) : undefined;
    const modelConfig = configRow?.kind === "model_config_put" ? configRow : undefined;
    const snapshot = this.plane.getSnapshot();
    const connectedDeviceIds = new Set(allConversationHosts(snapshot).map(device => device.deviceId));
    const parents = await this.history.spineHeads(targetConversationId);
    const nodeId = globalThis.crypto.randomUUID();
    const admission = await controller.sendReplicatedTurn(agentPromptSubmission({
      conversationId: targetConversationId, text, parents, nodeId, runId: globalThis.crypto.randomUUID(),
      authorDeviceId: this.deviceIdentity.deviceId, enrolledHostDeviceId: this.enrolledHost.hostDeviceId,
      enrolledHostEpoch: this.enrolledHost.hostEpoch, agent, modelConfig, connectedDeviceIds, nowMs: Date.now(),
    }));
    this.clearSentDraft(controller, targetConversationId, text);
    return { queued: admission === "offline" };
  }

  private clearSentDraft(controller: ConversationWorkspaceController, conversationId: string, text: string): void {
    if (this.workspaceController !== controller || controller.store.getDraft(conversationId).trim() !== text.trim()) return;
    controller.setDraft(conversationId, "");
    clearTimeout(this.workspacePersistenceTimer);
    this.workspacePersistenceTimer = undefined;
    this.persistWorkspaceIntent();
  }

  /** A browser keeps no replica, so its computer runs the prompt and writes it to the log. */
  private async sendControllerPrompt(
    text: string,
    conversationId: string,
    host: EnrolledHost,
    identity: DeviceSigningIdentity,
  ): Promise<void> {
    const turns = await this.openControllerTurns(host, identity);
    const runId = globalThis.crypto.randomUUID();
    this.sentRunIds.add(runId);
    try {
      await turns.submit(agentPromptSubmission({
        conversationId, text, parents: [], nodeId: globalThis.crypto.randomUUID(), runId,
        authorDeviceId: identity.deviceId, enrolledHostDeviceId: host.hostDeviceId,
        enrolledHostEpoch: host.hostEpoch, nowMs: Date.now(),
      }));
    } catch (error) {
      this.sentRunIds.delete(runId);
      throw error;
    }
  }

  private async openControllerTurns(host: EnrolledHost, identity: DeviceSigningIdentity): Promise<ControllerTurns> {
    const peer = { deviceId: host.hostDeviceId, signingPublicKey: host.hostSigningPublicKey, pairingEpoch: host.enrollmentEpoch };
    if (this.controllerTurns?.serves(peer)) return this.controllerTurns;
    const turns = await ControllerTurns.open({
      identity, accountId: this.accountId, host: peer,
      connected: () => this.plane.getSnapshot().connectedDevices.some(device => device.deviceId === peer.deviceId),
      send: envelope => this.plane.sendConversationWorkspaceEnvelope(envelope),
      threadChanged: conversationId => {
        if (conversationId === mainThreadId(DEFAULT_AGENT_ID) && this.workspaceController) {
          void this.syncWarmHistory(this.workspaceController);
        }
      },
    });
    if (this.controllerTurns?.serves(peer)) return this.controllerTurns;
    this.controllerTurns?.close();
    return this.controllerTurns = turns;
  }

  /**
   * True when a specialist's model config is missing or empty, so no computer can run it. Avatar
   * never reports this: its own config is seeded and never borrowed.
   */
  async profileModelMissing(conversationId: string): Promise<boolean> {
    if (!this.history) return false;
    const profileId = conversationId.split(":task:")[0] || conversationId;
    if (profileId === DEFAULT_AGENT_ID) return false;
    const configId = profileModelConfigId(profileId, await this.agentTemplate(profileId));
    const configRow = configId
      ? (await this.history.store.modelConfigs()).find(row => row.kind === "model_config_put" && row.configId === configId)
      : undefined;
    return configRow?.kind !== "model_config_put" || configRow.entries.length === 0;
  }

  /** The agent a conversation id names (its main thread is `thread:<agentId>`), when there is one. */
  private async agentTemplate(conversationId: string): Promise<ProfileTemplate | undefined> {
    if (!this.history) return undefined;
    const row = (await this.history.store.profileTemplates()).find(item => item.kind === "profile_template_put" && item.template.templateId === conversationId);
    return row?.kind === "profile_template_put" ? row.template : undefined;
  }

  /** The replicated projection for the transcript view, when enabled. */
  get replicatedHistory(): ReplicatedHistoryView | undefined {
    if (!this.history || !this.deviceIdentity) return undefined;
    const history = this.history;
    return this.historyView ??= {
      transcript: id => history.transcript(id),
      subscribe: listener => history.subscribe(listener),
      viewingDeviceId: this.deviceIdentity.deviceId,
    };
  }

  private historyView?: ReplicatedHistoryView;

  /** The open thread's replies as they are on screen: logged ones, then those still being written. */
  private visibleReplies(forCall = false): { conversationId: string; messages: VisibleReply[] } | undefined {
    const snapshot = this.workspaceController?.getViewSnapshot();
    const conversationId = forCall ? mainThreadId(DEFAULT_AGENT_ID) : snapshot?.activeConversationId;
    const projection = conversationId ? snapshot?.projections[conversationId] : undefined;
    if (!conversationId || !projection?.conversation) return undefined;
    const messages: VisibleReply[] = projection.messages.map(message => {
      const stream = message.status === "final" ? undefined : projection.streaming.find(item => item.messageId === message.messageId);
      return stream ? { ...message, text: stream.text, parts: stream.parts } : message;
    });
    return { conversationId, messages };
  }

  get profileReplica(): MobileHistoryReplication | undefined {
    return this.history;
  }

  private async ensureReplicatedHistory(): Promise<void> {
    const config = this.replicatedHistoryConfig;
    const host = this.enrolledHost;
    const identity = this.deviceIdentity;
    if (this.history || !config || !host || !identity || !host.enrollmentEpoch) return;
    try {
      const computers = (await this.deviceEnrollmentPersistence.loadComputers()).filter(computer => computer.accountId === this.accountId);
      this.history = await createMobileHistoryReplication({
        computers,
        invoke: config.invoke,
        accountId: this.accountId,
        displayName: this.displayName,
        identity,
        host: { hostDeviceId: host.hostDeviceId, hostSigningPublicKey: host.hostSigningPublicKey, enrollmentEpoch: host.enrollmentEpoch },
        routes: () => this.plane.getSnapshot(),
        send: envelope => this.plane.sendConversationWorkspaceEnvelope(envelope),
        onRejection: code => emitDeviceDebugEvent("conversation-trace", { traceKind: "replication-rejected", errorCode: code }),
      });
      this.replication = this.history.replication;
      const history = this.history;
      history.subscribe(() => {
        void this.refreshFromLog();
        this.reconcilePreferredHost(this.plane.getSnapshot());
      });
      await this.refreshFromLog();
      this.reconcilePreferredHost(this.plane.getSnapshot());
      this.enrollOtherComputers(this.plane.getSnapshot());
      for (const peer of history.newlySettledPeers(this.plane.getSnapshot())) {
        void history.replication.peerReady(peer).catch(error => emitDeviceDebugEvent("conversation-trace", {
          traceKind: "replication-advertisement-failed", errorCode: deviceDebugErrorCode(error),
        }));
      }
    } catch (error) {
      // History stays unavailable for this launch; requests to the computer still work.
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "replication-unavailable",
        errorCode: deviceDebugErrorCode(error),
      });
    }
  }

  /**
   * Like a desktop, the phone enrolls with every other computer of the account it
   * reaches, so each replicates history with it directly. The chosen computer,
   * which runs what this phone asks for, does not change. A failed exchange is
   * asked again only when OpenRTC reports a new snapshot.
   */
  private enrollOtherComputers(snapshot: BrowserMeshSnapshot): void {
    const history = this.history;
    const identity = this.deviceIdentity;
    const chosen = this.enrolledHost?.hostDeviceId;
    if (!history || !identity || !chosen) return;
    for (const { deviceId } of allConversationHosts(snapshot)) {
      if (deviceId === chosen || deviceId === identity.deviceId || this.enrollingComputers.has(deviceId)
        || this.otherComputers?.get(deviceId)) continue;
      this.enrollingComputers.add(deviceId);
      this.otherComputers ??= new DeviceEnrollmentExchange({ identity, transport: this.plane });
      void this.otherComputers.ensure(deviceId).then(computer => this.keepComputer(history, {
        accountId: this.accountId,
        hostDeviceId: deviceId,
        hostSigningPublicKey: computer.hostSigningPublicKey,
        enrollmentEpoch: computer.enrollmentEpoch,
      })).catch(error => emitDeviceDebugEvent("conversation-trace", {
        traceKind: "computer-enrollment-failed", targetDeviceId: deviceId, errorCode: deviceDebugErrorCode(error),
      })).finally(() => this.enrollingComputers.delete(deviceId));
    }
  }

  /** Save a computer's key natively before trusting it in history. */
  private async keepComputer(history: MobileHistoryReplication, computer: EnrolledComputerKey): Promise<void> {
    const others = (await this.deviceEnrollmentPersistence.loadComputers())
      .filter(known => known.accountId === this.accountId && known.hostDeviceId !== computer.hostDeviceId);
    await this.deviceEnrollmentPersistence.storeComputers([...others, computer]);
    await history.enroll(computer);
  }

  /** The threads and the computer's approval registers, as far as they have replicated here. */
  private async refreshFromLog(): Promise<void> {
    const controller = this.workspaceController;
    const host = this.enrolledHost;
    if (!controller || !host?.hostEpoch || !this.history) return;
    try {
      const conversations = await readLogWorkspace(this.history.store, { hostDeviceId: host.hostDeviceId, hostEpoch: host.hostEpoch });
      const registers = await this.history.store.approvalRegisters();
      if (this.workspaceController !== controller) return;
      controller.store.setConversations(conversations);
      controller.store.setApprovals(approvalSummaries(registers, host.hostDeviceId));
    } catch (error) {
      emitDeviceDebugEvent("conversation-trace", { traceKind: "history-unavailable", errorCode: deviceDebugErrorCode(error) });
    }
  }

  async retryConversationResponse(
    assistantMessageId: string,
    conversationId: string,
  ): Promise<{ queued: boolean }> {
    const controller = this.requireWorkspaceController();
    const projection = controller.getSnapshot().projections[conversationId];
    const run = projection?.runs.find((candidate) => candidate.assistantMessageId === assistantMessageId);
    if (!run) throw new Error("The failed response is unavailable.");
    const prompt = projection?.messages.find((message) => message.messageId === run.userMessageId);
    if (!prompt) throw new Error("The failed response is unavailable.");
    // The same thing is asked again as a new turn. Once that is recorded, the failed
    // exchange leaves the transcript on every device.
    const sent = await this.sendConversationPrompt(prompt.text, conversationId);
    await this.history?.removeMessages(conversationId, [run.userMessageId, run.assistantMessageId]);
    return sent;
  }

  /** Takes messages out of the conversation on every device. */
  async deleteConversationMessages(conversationId: string, messageIds: readonly string[]): Promise<void> {
    if (!this.history) throw new Error("This phone's history is not ready.");
    await this.history.removeMessages(conversationId, messageIds);
  }

  async requestHostMaintenance(request: HostMaintenanceRequest): Promise<HostMaintenanceResult> {
    return this.requireWorkspaceController().requestHostMaintenance(request);
  }

  async requestAssistantMemory(
    conversationId: string,
    request: ReadOnlyMemoryControlRequest,
  ): Promise<MemoryControlResult> {
    return this.requireWorkspaceController().requestMemory(conversationId, request);
  }

  async decideApproval(
    permissionRequestId: string,
    decision: ApprovalChoice | "cancel",
  ): Promise<void> {
    await this.requireWorkspaceController().decideApproval(permissionRequestId, decision);
    this.decidedApprovalIds.add(permissionRequestId);
    this.notify();
  }

  private async sendHarnessCommand(
    input: Record<string, unknown> & { action: HarnessCommand["action"] },
    awaitResult = false,
    targetHarnessId?: string,
    targetHostDeviceId?: string,
  ): Promise<HarnessResultEnvelope | undefined> {
    const interactiveRole = input.action === "role.execute";
    // Read requests have no durable offline intent. Wait for this consumer's
    // existing activation promise before starting response deadlines or sending.
    // Mutations retain their existing durable enqueue path when a host is offline.
    if (interactiveRole || input.action === "fleet.list" || input.action === "model.status" || input.action === "model.catalog" || input.action === "jobs.list" || input.action === "profile.read") {
      try { await this.startPromise; } catch (error) {
        throw new Error(openRtcStartupFailureMessage(error)
          ?? "Secure device access could not start. Check the device diagnostics.");
      }
      if (!this.started) throw new Error(this.startupFailure ?? "Secure device access is not ready.");
    }
    const hostDeviceId = targetHostDeviceId ?? this.enrolledHost?.hostDeviceId;
    if (!hostDeviceId) throw new Error("Connect this device to a Hermes host first.");
    // A role turn is addressed to the enrolled host it was checked against.
    if (interactiveRole && hostDeviceId !== this.enrolledHost?.hostDeviceId) {
      throw new Error("The enrolled Hermes host changed before this turn was sent.");
    }
    if (interactiveRole && !this.enrolledHarnessHostOnline()) {
      throw new Error("The enrolled Hermes host is offline.");
    }
    const harnessId = targetHarnessId ?? this.selectedHarnessId ?? createHarnessId(hostDeviceId, "default");
    const authorityEpoch = this.harnessFleet.harnesses[harnessId]?.authorityEpoch
      ?? this.enrolledHost?.harnessAuthorityEpoch
      ?? `authority-${hostDeviceId}`;
    const commandId = `command-${crypto.randomUUID()}`;
    const now = new Date();
    const timeoutMs = interactiveRole ? 180_000 : 30_000;
    const command = harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "command",
      messageId: `message-${crypto.randomUUID()}`,
      senderDeviceId: this.deviceId,
      targetDeviceId: hostDeviceId,
      harnessId,
      authorityEpoch,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + (interactiveRole ? timeoutMs : 5 * 60_000)).toISOString(),
      command: {
        ...input,
        commandId,
        expectedAuthorityEpoch: authorityEpoch,
      },
    });
    const completion = awaitResult
      ? new Promise<HarnessResultEnvelope>((resolve, reject) => {
          const timeout = setTimeout(() => {
            this.pendingHarnessCommands.delete(commandId);
            reject(new Error(interactiveRole ? "Hermes role turn timed out." : "Hermes task operation timed out."));
          }, timeoutMs);
          this.pendingHarnessCommands.set(commandId, {
            resolve, reject, timeout,
            ...(interactiveRole ? { roleRoute: { harnessId, authorityEpoch } } : {}),
          });
        })
      : undefined;
    // A role turn expires with its caller. A reconnect must not replay it
    // after the dispatcher has started the explicitly configured backup.
    if (interactiveRole) {
      void this.plane.sendHarnessMessage(command).catch((error: unknown) => {
        const pending = this.pendingHarnessCommands.get(commandId);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pendingHarnessCommands.delete(commandId);
        pending.reject(new HarnessRpcError(error instanceof Error ? error.message : String(error)));
      });
      return completion;
    }
    try {
      await this.harnessDelivery.enqueue(command);
      this.harnessCommandActions.set(commandId, command.command.action);
      this.harnessCommandTargets.set(commandId, command.targetDeviceId);
      this.notify();
      await this.plane.sendHarnessMessage(command);
      await this.harnessDelivery.recordAttempt(command.messageId, new Date().toISOString());
    } catch (error) {
      const pending = this.pendingHarnessCommands.get(commandId);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingHarnessCommands.delete(commandId);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
      this.connectionMessage = "Hermes task delivery is waiting for the host to reconnect.";
      this.notify();
      throw error;
    }
    return completion;
  }

  private enrolledHarnessHostOnline(): boolean {
    const hostDeviceId = this.enrolledHost?.hostDeviceId;
    return enrolledConversationHosts(this.plane.getSnapshot(), hostDeviceId).some((device) =>
      device.capabilities.some((capability) => capability.id === "assistant.harness.v1" && capability.kind === "host"));
  }

  private enrolledHostHarnessId(): string {
    const hostDeviceId = this.enrolledHost?.hostDeviceId;
    if (!hostDeviceId) throw new Error("Connect this device to a Hermes host first.");
    const localHarnesses = Object.values(this.harnessFleet.harnesses)
      .filter((harness) => harness.hostDeviceId === hostDeviceId);
    return localHarnesses.find((harness) => harness.profileId === "default")?.harnessId
      ?? localHarnesses[0]?.harnessId
      ?? createHarnessId(hostDeviceId, "default");
  }

  private isFleetHost(deviceId: string): boolean {
    return Object.values(this.harnessFleet.harnesses).some((harness) => harness.hostDeviceId === deviceId);
  }

  /**
   * A host other than the enrolled one may only change or remove its own
   * profiles. Jobs, runs, migrations and the fleet cursor stay with the
   * enrolled host, which owns this projection's ordering.
   */
  private acceptsSecondaryHostEvent(message: HarnessWireMessage & { type: "event" }): boolean {
    const current = this.harnessFleet.harnesses[message.harnessId];
    if (current && current.hostDeviceId !== message.senderDeviceId) return false;
    if (message.event === "fleet.changed") {
      const parsed = harnessDescriptorSchema.safeParse(message.payload);
      return parsed.success && parsed.data.hostDeviceId === message.senderDeviceId;
    }
    return message.event === "fleet.removed" && Boolean(current);
  }

  private async receiveHarnessMessage(message: HarnessWireMessage): Promise<void> {
    const hostDeviceId = this.enrolledHost?.hostDeviceId;
    if (!hostDeviceId || message.targetDeviceId !== this.deviceId) return;
    // Profile commands may target any host on the account roster, so their
    // replies and roster events arrive from hosts other than the enrolled one.
    if (message.senderDeviceId !== hostDeviceId && !this.isFleetHost(message.senderDeviceId)) return;
    if (message.type === "ack") {
      await this.harnessDelivery.acknowledge(message);
      return;
    }
    const fromEnrolledHost = message.senderDeviceId === hostDeviceId;
    if (message.type === "event") {
      if (!fromEnrolledHost && !this.acceptsSecondaryHostEvent(message)) return;
      const next = reduceHarnessFleetEvent(this.harnessFleet, message);
      // Fleet cursors are per-host sequences; only the enrolled host's cursor pages this projection.
      this.harnessFleet = fromEnrolledHost ? next : { ...next, cursor: this.harnessFleet.cursor };
      if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS === "1" && message.event.startsWith("job.")) {
        emitE2eEvent("harness-projection-event", {
          event: message.event,
          jobId: message.jobId,
          harnessId: message.harnessId,
          jobCount: Object.keys(this.harnessFleet.jobs).length,
          migrationCount: Object.keys(this.harnessFleet.migrations).length,
        });
      }
      if (
        import.meta.env.VITE_ASSISTANT_E2E_HARNESS_TWO_CONTROLLERS === "1"
        && message.event === "job.changed"
        && message.payload
      ) {
        const job = hermesJobSchema.parse(message.payload);
        this.maybeRunE2eHarnessRevisionRace(job);
        this.maybeConvergeE2eHarnessRevisionRace(job);
      }
      this.emitConvergedHarnessMigrations(hostDeviceId);
      this.notify();
      return;
    }
    if (message.type !== "result") return;
    if (message.action === "role.execute") {
      const pending = this.pendingHarnessCommands.get(message.commandId);
      // Role turns go only to the enrolled host; no other roster host may answer one.
      if (!pending?.roleRoute || !fromEnrolledHost
        || message.harnessId !== pending.roleRoute.harnessId
        || message.authorityEpoch !== pending.roleRoute.authorityEpoch) return;
      clearTimeout(pending.timeout);
      this.pendingHarnessCommands.delete(message.commandId);
      if (message.status === "completed") pending.resolve(message);
      else pending.reject(new MobileHarnessCommandError(
        message.error?.message ?? "Hermes could not complete the role turn.", message,
      ));
      return;
    }
    // Only the host a command was sent to may answer it; an unsolicited result
    // from another roster host must not replace the roster or job lists.
    const target = this.harnessCommandTargets.get(message.commandId);
    if (!fromEnrolledHost && target !== message.senderDeviceId) return;
    const action = this.harnessCommandActions.get(message.commandId) ?? (fromEnrolledHost ? message.action : undefined);
    this.harnessCommandActions.delete(message.commandId);
    this.harnessCommandTargets.delete(message.commandId);
    await this.harnessDelivery.recordResult(message);
    if (message.status === "completed") {
      if (action === "fleet.list" && Array.isArray(message.payload)) {
        const harnesses = Object.fromEntries(message.payload.map((value) => {
          const harness = harnessDescriptorSchema.parse(value);
          return [harness.harnessId, harness];
        }));
        this.harnessFleet = { ...this.harnessFleet, harnesses };
        if (!this.selectedHarnessId || !harnesses[this.selectedHarnessId]) {
          this.selectedHarnessId = Object.keys(harnesses)[0];
        }
        if (
          import.meta.env.VITE_ASSISTANT_E2E_HARNESS === "1"
          && this.e2eRole === "primary"
          && !this.e2eHarnessTaskStarted
          && this.selectedHarnessId
        ) {
          this.e2eHarnessTaskStarted = true;
          void this.createHarnessTask({
            name: "Native fleet briefing",
            prompt: "Return the deterministic Hermes fleet marker.",
            schedule: "0 8 * * *",
          }).catch((error) => emitE2eEvent("harness-job-error", {
            stage: "create",
            message: error instanceof Error ? error.message : String(error),
          }));
        }
      } else if (action === "jobs.list" && Array.isArray(message.payload)) {
        const jobs = Object.fromEntries(message.payload.map((value) => {
          const job = hermesJobSchema.parse(value);
          return [job.jobId, job];
        }));
        this.harnessFleet = { ...this.harnessFleet, jobs };
      } else if (action === "jobs.delete" && message.payload && typeof message.payload === "object") {
        const jobId = (message.payload as Record<string, unknown>).jobId;
        if (typeof jobId === "string") {
          const jobs = { ...this.harnessFleet.jobs };
          delete jobs[jobId];
          this.harnessFleet = { ...this.harnessFleet, jobs };
        }
      } else if (action === "jobs.migrate" && message.payload) {
        const migration = jobMigrationSchema.parse(message.payload);
        this.harnessFleet = {
          ...this.harnessFleet,
          migrations: { ...this.harnessFleet.migrations, [migration.migrationId]: migration },
        };
        if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS === "1") {
          emitE2eEvent("harness-job-migrated-ok", {
            hostDeviceId,
            migrationId: migration.migrationId,
            sourceHarnessId: migration.sourceHarnessId,
            targetHarnessId: migration.targetHarnessId,
            state: migration.state,
          });
        }
      } else if (action?.startsWith("jobs.") && message.payload) {
        const job = hermesJobSchema.parse(message.payload);
        this.harnessFleet = { ...this.harnessFleet, jobs: { ...this.harnessFleet.jobs, [job.jobId]: job } };
        if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS === "1" && action === "jobs.create") {
          emitE2eEvent("harness-job-created-ok", {
            hostDeviceId,
            harnessId: job.harnessId,
            jobId: job.jobId,
            revision: job.revision,
          });
          void this.runHarnessTask(job.jobId, job.revision).catch((error) => emitE2eEvent("harness-job-error", {
            stage: "run",
            message: error instanceof Error ? error.message : String(error),
          }));
        } else if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS === "1" && action === "jobs.run") {
          emitE2eEvent("harness-job-run-ok", {
            hostDeviceId,
            harnessId: job.harnessId,
            jobId: job.jobId,
            revision: job.revision,
            lastRunAt: job.lastRunAt,
          });
          if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS_TWO_CONTROLLERS !== "1") {
            this.startE2eHarnessMigration(job);
          }
        } else if (
          import.meta.env.VITE_ASSISTANT_E2E_HARNESS_TWO_CONTROLLERS === "1"
          && action === "jobs.update"
          && this.e2eHarnessRaceStarted
        ) {
          emitE2eEvent("harness-revision-race-winner", {
            deviceId: this.deviceId,
            role: this.e2eRole,
            jobId: job.jobId,
            revision: job.revision,
            name: job.name,
          });
        }
      }
      this.connectionMessage = undefined;
    } else {
      if (action !== "model.catalog") {
        this.connectionMessage = message.error?.message ?? "Hermes could not complete the task operation.";
      }
      if (
        import.meta.env.VITE_ASSISTANT_E2E_HARNESS_TWO_CONTROLLERS === "1"
        && action === "jobs.update"
        && message.status === "conflict"
      ) {
        emitE2eEvent("harness-revision-race-stale", {
          deviceId: this.deviceId,
          role: this.e2eRole,
          jobId: this.e2eHarnessRaceJobId,
          canonicalRevision: message.canonicalRevision,
        });
      }
    }
    const pending = this.pendingHarnessCommands.get(message.commandId);
    if (pending && !pending.roleRoute) {
      clearTimeout(pending.timeout);
      this.pendingHarnessCommands.delete(message.commandId);
      if (message.status === "completed") pending.resolve(message);
      else pending.reject(new MobileHarnessCommandError(
        message.error?.message ?? "Hermes could not complete the task operation.",
        message,
      ));
    }
    if (message.senderDeviceId === hostDeviceId) {
      await this.durableHarnessFleet?.saveProjection(hostDeviceId, message.authorityEpoch, this.harnessFleet);
    }
    this.notify();
  }

  private emitConvergedHarnessMigrations(hostDeviceId: string): void {
    if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS !== "1") return;
    for (const migration of Object.values(this.harnessFleet.migrations)) {
      if (migration.state !== "committed" || this.e2eConvergedMigrationIds.has(migration.migrationId)) continue;
      const source = this.harnessFleet.jobs[migration.sourceJobId];
      const target = migration.targetJobId ? this.harnessFleet.jobs[migration.targetJobId] : undefined;
      if (!source || !target || source.enabled || !target.enabled) continue;
      const enabledCopies = [source, target].filter((job) => job.enabled);
      if (enabledCopies.length !== 1) continue;
      this.e2eConvergedMigrationIds.add(migration.migrationId);
      emitE2eEvent("harness-job-migration-converged", {
        hostDeviceId,
        migrationId: migration.migrationId,
        sourceHarnessId: migration.sourceHarnessId,
        sourceJobId: source.jobId,
        sourceEnabled: source.enabled,
        targetHarnessId: migration.targetHarnessId,
        targetHostDeviceId: migration.targetHostDeviceId,
        targetJobId: target.jobId,
        targetEnabled: target.enabled,
        enabledCopies: enabledCopies.length,
      });
    }
  }

  private maybeRunE2eHarnessRevisionRace(job: HermesJob): void {
    if (
      this.e2eHarnessRaceStarted
      || job.name !== "Native fleet briefing"
      || !job.lastRunAt
    ) return;
    this.e2eHarnessRaceStarted = true;
    this.e2eHarnessRaceExpectedRevision = job.revision;
    this.e2eHarnessRaceJobId = job.jobId;
    void this.updateHarnessTask(job.jobId, job.revision, {
      name: `Native fleet briefing (${this.e2eRole})`,
    }).catch((error) => {
      if (error instanceof MobileHarnessCommandError && error.result.status === "conflict") return;
      emitE2eEvent("harness-job-error", {
        stage: `revision-race-${this.e2eRole}`,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private maybeConvergeE2eHarnessRevisionRace(job: HermesJob): void {
    if (
      this.e2eHarnessRaceConverged
      || !this.e2eHarnessRaceStarted
      || this.e2eHarnessRaceExpectedRevision === undefined
      || job.revision <= this.e2eHarnessRaceExpectedRevision
      || !/^Native fleet briefing \((primary|secondary)\)$/.test(job.name)
    ) return;
    this.e2eHarnessRaceConverged = true;
    emitE2eEvent("harness-revision-race-converged", {
      deviceId: this.deviceId,
      role: this.e2eRole,
      jobId: job.jobId,
      revision: job.revision,
      name: job.name,
    });
    if (this.e2eRole === "primary") this.startE2eHarnessMigration(job);
  }

  private startE2eHarnessMigration(job: HermesJob): void {
    const migrationTarget = Object.values(this.harnessFleet.harnesses)
      .find((candidate) => candidate.harnessId !== job.harnessId);
    if (!migrationTarget || this.e2eHarnessMigrationStarted) return;
    this.e2eHarnessMigrationStarted = true;
    void this.migrateHarnessTask(job.jobId, job.revision, migrationTarget.harnessId)
      .catch((error) => emitE2eEvent("harness-job-error", {
        stage: "migrate",
        message: error instanceof Error ? error.message : String(error),
      }));
  }

  private flushHarnessOutbox(): Promise<void> {
    if (this.harnessFlushPromise) return this.harnessFlushPromise;
    const flush = this.performHarnessOutboxFlush().finally(() => {
      if (this.harnessFlushPromise === flush) this.harnessFlushPromise = undefined;
    });
    this.harnessFlushPromise = flush;
    return flush;
  }

  private async performHarnessOutboxFlush(): Promise<void> {
    const hostDeviceId = this.enrolledHost?.hostDeviceId;
    if (!hostDeviceId) return;
    if (!enrolledConversationHosts(this.plane.getSnapshot(), hostDeviceId)
      .some((device) => device.deviceId === hostDeviceId)) return;
    const version = this.lifecycleVersion;
    const now = Date.now();
    for (const entry of await this.harnessDelivery.pending(hostDeviceId)) {
      if (version !== this.lifecycleVersion) return;
      if (Date.parse(entry.message.expiresAt) <= now) {
        await this.harnessDelivery.discard(entry.message.messageId, "expired", new Date(now).toISOString());
        continue;
      }
      if (entry.lastAttemptAt && now - Date.parse(entry.lastAttemptAt) < HARNESS_OUTBOX_RETRY_MS) continue;
      this.harnessCommandActions.set(
        entry.message.command.commandId,
        entry.message.command.action,
      );
      this.harnessCommandTargets.set(entry.message.command.commandId, entry.message.targetDeviceId);
      await this.harnessDelivery.recordAttempt(
        entry.message.messageId,
        new Date().toISOString(),
      );
      await this.plane.sendHarnessMessage(entry.message);
    }
  }

  private async receiveConversationMessage(
    message: ConversationWireMessage,
    openRtcSenderDeviceId?: string,
  ): Promise<void> {
    emitDeviceDebugEvent("conversation-trace", {
      deviceId: this.deviceId,
      conversationType: message.type,
      workspaceKind: message.type === "workspace" ? message.payload.payload.kind : undefined,
      errorCode: message.type === "workspace" && message.payload.payload.kind === "workspace_error" ? message.payload.payload.code : undefined,
      traceKind: "conversation-received",
    });
    if (message.type === "workspace") {
      if (isReplicationPayload(message.payload.payload)) {
        await (this.replication ?? this.controllerTurns)?.receive(message.payload);
        return;
      }
      emitE2eEvent("workspace-envelope-trace", {
        direction: "host-to-client",
        payloadKind: message.payload.payload.kind,
        phase: "received",
      });
    }
    if (message.type === "device_enrollment_result") {
      const pending = this.pendingEnrollment;
      if (
        !pending
        || message.payload.senderDeviceId !== pending.hostDeviceId
        || message.payload.targetDeviceId !== this.deviceId
      ) {
        this.otherComputers?.receive(message.payload);
        return;
      }
      try {
        const result = await verifyDeviceEnrollmentResult(message.payload.result, {
          expectedRequestId: pending.requestId,
          expectedSenderDeviceId: pending.hostDeviceId,
          expectedTargetDeviceId: this.deviceId,
          expectedHostSigningPublicKey: pending.pinnedHostSigningPublicKey,
        });
        if (!result.accepted) {
          // Say why, even when a background refresh of a saved enrollment is refused.
          this.connectionMessage = result.message;
          if (pending.quiet && result.message === DEVICE_ACCESS_REVOKED) this.stopRevokedWorkspace();
          throw new Error(result.message);
        }
        if (
          !result.enrollmentEpoch
          || !result.hostEpoch
          || !result.harnessAuthorityEpoch
          || !result.workspaceProtocolVersions?.includes(
            ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
          )
        ) {
          throw new Error("The Assistant host does not support synchronized conversations.");
        }
        const previous = this.enrolledHost;
        const sameEnrollment = Boolean(this.workspaceController && previous
          && previous.hostDeviceId === pending.hostDeviceId
          && previous.enrollmentEpoch === result.enrollmentEpoch
          && previous.hostEpoch === result.hostEpoch
          && JSON.stringify(previous.hostSigningPublicKey) === JSON.stringify(result.hostSigningPublicKey));
        this.enrolledHost = {
          accountId: this.accountId,
          hostDeviceId: pending.hostDeviceId,
          openRtcDeviceId: openRtcSenderDeviceId,
          hostSigningPublicKey: result.hostSigningPublicKey,
          enrollmentEpoch: result.enrollmentEpoch,
          hostEpoch: result.hostEpoch,
          workspaceProtocolVersions: result.workspaceProtocolVersions,
          harnessAuthorityEpoch: result.harnessAuthorityEpoch,
          enrolledAt: result.decidedAt,
        };
        await this.deviceEnrollmentPersistence.storeHost(this.enrolledHost);
        const wasRevoked = this.hostAccessRevoked;
        this.hostAccessRevoked = false;
        if (sameEnrollment) {
          // A refresh of the same pairing only renews the authority epoch; keep
          // the live workspace, which is already synchronizing.
          this.enrollmentStatus = "enrolled";
          this.connectionMessage = result.message;
          pending.resolve();
          if (wasRevoked) void this.synchronizeWorkspace();
          if (previous?.harnessAuthorityEpoch !== result.harnessAuthorityEpoch) {
            void this.refreshHarnessFleet().catch(() => undefined);
          }
          return;
        }
        this.workspaceIntentToHydrate = (await loadMobileConversationWorkspaceState(
          this.enrolledHost.hostDeviceId, this.enrolledHost.hostEpoch))?.intent;
        if (this.history) await this.keepComputer(this.history, this.enrolledHost);
        else await this.ensureReplicatedHistory();
        this.configureWorkspaceController();
        this.selectedDeviceId = pending.hostDeviceId;
        this.enrollmentStatus = "enrolled";
        this.connectionMessage = result.message;
        emitDeviceDebugEvent("device-enrollment-complete", {
          deviceId: this.deviceId,
          targetDeviceId: pending.hostDeviceId,
          enrollmentStatus: "enrolled",
        });
        emitE2eEvent("device-enrollment-ok", {
          app: "mobile",
          clientDeviceId: this.deviceId,
          hostDeviceId: pending.hostDeviceId,
          requestId: result.requestId,
          enrollmentEpoch: result.enrollmentEpoch,
          channelId: "assistant.conversation.v1",
          scope: "user-device",
        });
        pending.resolve();
        void this.synchronizeWorkspace();
        void this.refreshHarnessFleet().catch((error) => {
          if (import.meta.env.VITE_ASSISTANT_E2E_HARNESS === "1") {
            emitE2eEvent("harness-job-error", {
              stage: "fleet-list",
              message: error instanceof Error ? error.message : String(error),
            });
          }
        });
      } catch (error) {
        if (!pending.quiet) {
          this.enrollmentStatus = "error";
          this.connectionMessage = error instanceof Error ? error.message : String(error);
        }
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        clearTimeout(pending.timeout);
        if (this.pendingEnrollment === pending) this.pendingEnrollment = undefined;
        this.notify();
      }
      return;
    }
    if (message.type === "workspace") {
      const controller = this.workspaceController;
      const hostDeviceId = this.enrolledHost?.hostDeviceId;
      if (!controller || !hostDeviceId) return;
      if (message.payload.senderDeviceId !== hostDeviceId) return;
      try {
        await controller.receive(message.payload, hostDeviceId);
      } catch (error) {
        const payloadKind = message.payload.payload.kind;
        const diagnosticTerms = deviceDebugErrorTerms(error);
        // Older hosts still peer-subscribe controllers with the account
        // workspace id. Controllers verify against the enrollment host epoch,
        // so those one-way subscribe/unsubscribe frames are noise — not a
        // broken reply path.
        if (
          error instanceof Error
          && error.message === "Conversation envelope host epoch is stale."
          && (payloadKind === "subscribe_conversation" || payloadKind === "unsubscribe_conversation")
        ) {
          emitDeviceDebugEvent("conversation-trace", {
            traceKind: "workspace-peer-subscription-ignored",
            workspaceKind: payloadKind,
            errorCode: deviceDebugErrorCode(error),
            diagnosticTerms,
          });
          return;
        }
        this.workspaceStatus = "error";
        this.connectionMessage =
          "A reply from your computer could not be read.";
        console.warn("Assistant workspace receive failed", {
          workspaceKind: payloadKind,
          errorCode: deviceDebugErrorCode(error),
          diagnosticTerms,
        });
        emitDeviceDebugEvent("conversation-trace", {
          traceKind: "workspace-receive-failed",
          workspaceKind: payloadKind,
          errorCode: deviceDebugErrorCode(error),
          diagnosticTerms,
        });
        if (
          error instanceof Error
          && error.message === "Conversation envelope signature is invalid."
          && this.enrolledHost?.hostDeviceId === hostDeviceId
          && !this.hostSwitchInProgress
          && Date.now() - this.hostSigningRecoveryLastAttemptAt > 30_000
          && enrolledConversationHosts(this.plane.getSnapshot(), hostDeviceId)
            .some((device) => device.deviceId === hostDeviceId)
        ) {
          // OpenRTC has admitted this exact same-account device ID. A host
          // credential rotation changes its Assistant signing key as well;
          // save local intent before obtaining a fresh signed enrollment.
          this.hostSigningRecoveryLastAttemptAt = Date.now();
          emitDeviceDebugEvent("conversation-trace", {
            traceKind: "host-signing-reenrollment-started",
            targetDeviceId: hostDeviceId,
          });
          void this.switchConversationHost(hostDeviceId).catch((recoveryError) => {
            emitDeviceDebugEvent("conversation-trace", {
              traceKind: "host-signing-reenrollment-failed",
              targetDeviceId: hostDeviceId,
              errorCode: deviceDebugErrorCode(recoveryError),
            });
          });
        }
        void error;
      }
      this.notify();
      return;
    }
  }

  private applyPlaneSnapshot(snapshot: BrowserMeshSnapshot): void {
    const routeRevision = snapshot.applicationRouteRevision ?? 0;
    const routeChanged = routeRevision !== this.workspaceRouteRevision;
    this.workspaceRouteRevision = routeRevision;
    if (this.history) {
      // Trigger (a): each newly settled route starts replication.
      const history = this.history;
      void history.refreshRoster().then(() => Promise.all(history.newlySettledPeers(snapshot).map(peer =>
        history.replication.peerReady(peer)))).catch(error => {
        emitDeviceDebugEvent("conversation-trace", {
          traceKind: "replication-advertisement-failed",
          errorCode: deviceDebugErrorCode(error),
        });
      });
    } else if (routeChanged && this.controllerTurns) {
      void this.controllerTurns.routeReady().catch(error => {
        emitDeviceDebugEvent("conversation-trace", {
          traceKind: "controller-turn-resume-failed",
          errorCode: deviceDebugErrorCode(error),
        });
      });
    } else if (routeChanged && this.replication) {
      for (const peer of snapshot.connectedDevices) {
        void this.replication.peerReady(peer.deviceId).catch(error => {
          emitDeviceDebugEvent("conversation-trace", {
            traceKind: "replication-advertisement-failed",
            errorCode: deviceDebugErrorCode(error),
          });
        });
      }
    }
    const hosts = enrolledConversationHosts(snapshot, this.enrolledHost?.hostDeviceId);
    const workspaceHostIsOnline = hosts.some(
      (device) => device.deviceId === this.enrolledHost?.hostDeviceId,
    );
    if (!this.selectedDeviceId || !hosts.some((device) => device.deviceId === this.selectedDeviceId)) {
      this.selectedDeviceId = hosts[0]?.deviceId;
    }
    this.notify();
    if (workspaceHostIsOnline && !this.workspaceHostWasOnline) {
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-host-route-settled" });
    }
    if (workspaceHostIsOnline) {
      if (routeChanged || !this.workspaceHostWasOnline) {
        // Synchronize at once and re-confirm the enrollment beside it. The host
        // checks its own pairing on every request, so sync never waits for the
        // answer. The refresh keeps the pinned host key and picks up the host's
        // current authority epoch and pairing. No user action is needed.
        if (!this.workspaceController && this.enrolledHost && !supportsWorkspaceEnrollment(this.enrolledHost)) {
          // A saved enrollment describes the protocol negotiated at that time.
          void this.enrollWithHost(this.enrolledHost.hostDeviceId).catch(() => undefined);
        } else {
          void this.synchronizeWorkspace();
          if (this.enrolledHost && this.workspaceController) {
            void this.enrollWithHost(this.enrolledHost.hostDeviceId, { refresh: true }).catch(() => undefined);
          }
        }
      }
    }
    this.workspaceHostWasOnline = workspaceHostIsOnline;
    this.enrollOtherComputers(snapshot);
    // A saved host that is no longer anywhere in the account's roster (for
    // example after its device id changed) can never come back: forget it so
    // the device enrolls with an online host. An offline host stays selected.
    if (
      this.enrolledHost && !workspaceHostIsOnline && !this.hostSwitchInProgress
      && (!this.pendingEnrollment || this.pendingEnrollment.quiet)
      && snapshot.knownDeviceIds && !snapshot.knownDeviceIds.includes(this.enrolledHost.hostDeviceId)
      && (!this.enrolledHost.openRtcDeviceId || !snapshot.knownDeviceIds.includes(this.enrolledHost.openRtcDeviceId))
    ) {
      void this.clearHostEnrollment()
        .then(() => this.applyPlaneSnapshot(this.plane.getSnapshot()))
        .catch(() => undefined);
      return;
    }
    if (!this.pendingEnrollment && !this.hostSwitchInProgress) {
      this.reconcilePreferredHost(snapshot);
    }
  }

  private hasActiveConversationStreaming(): boolean {
    const projections = this.workspaceController?.getViewSnapshot().projections;
    if (!projections) return false;
    return Object.values(projections).some((projection) => projection.streaming.length > 0);
  }

  /**
   * Automatically enroll with or switch to the first available online host
   * from the active profile's priority list (`spawnDeviceIds`, then its
   * replicated model config). Never interrupts an active voice call or stream.
   */
  private reconcilePreferredHost(snapshot: BrowserMeshSnapshot): void {
    if (this.hostSwitchInProgress || this.activeVoiceCallId || this.hasActiveConversationStreaming()) return;
    if (this.pendingEnrollment && !this.pendingEnrollment.quiet) return;
    const visibleCandidates = snapshot.conversationHostCandidates
      ?? snapshot.conversationHosts
      ?? snapshot.llmDevices;
    const e2eHost = isE2eEnabled()
      ? String(import.meta.env.VITE_ASSISTANT_E2E_HOST_ID ?? "").trim()
      : "";
    const candidates = e2eHost
      ? visibleCandidates.filter((device) => e2eHost.endsWith("*")
        ? device.deviceId.startsWith(e2eHost.slice(0, -1))
        : device.deviceId === e2eHost)
      : visibleCandidates;
    const revision = ++this.preferredHostCheckRevision;
    if (candidates.length === 0) return;
    void (async () => {
      let agent: ProfileTemplate | undefined;
      let modelConfig: import("@assistant/core/conversation").ModelConfig | undefined;
      if (this.history) {
        try {
          const activeId = this.workspaceController?.getViewSnapshot().activeConversationId ?? mainThreadId(DEFAULT_AGENT_ID);
          const profileId = activeId.split(":task:")[0] || DEFAULT_AGENT_ID;
          // A specialist never borrows Avatar's template or config when its own is missing.
          agent = await this.agentTemplate(profileId);
          const configs = await this.history.store.modelConfigs();
          const configId = profileModelConfigId(profileId, agent);
          const configRow = configId ? configs.find((row) => row.kind === "model_config_put" && row.configId === configId) : undefined;
          modelConfig = configRow?.kind === "model_config_put" ? configRow : undefined;
        } catch {
          // Replica unavailable during startup; fall back to available candidates.
        }
      }
      if (revision !== this.preferredHostCheckRevision) return;
      if (this.hostSwitchInProgress || this.activeVoiceCallId || this.hasActiveConversationStreaming()) return;
      if (this.pendingEnrollment && !this.pendingEnrollment.quiet) return;
      const currentHostId = this.enrolledHost?.hostDeviceId;
      const currentOnline = Boolean(currentHostId && candidates.some((device) => device.deviceId === currentHostId));
      const { hostDeviceId: preferred, matchedPriority } = selectHostFromProfilePriority({
        candidates,
        currentHostDeviceId: currentHostId,
        agent,
        modelConfig,
      });
      if (!this.enrolledHost) {
        // The lists this phone holds may be older than every computer it can
        // reach. It only learns the current ones from a computer, so any will do.
        void this.enrollWithHost(preferred ?? candidates[0]!.deviceId).catch(() => undefined);
        return;
      }
      if (!preferred) return;
      if (preferred !== currentHostId && (matchedPriority || !currentOnline)) {
        void this.switchConversationHost(preferred).catch(() => undefined);
      }
    })();
  }

  readonly openReport = async (report: MarkdownReport): Promise<void> => {
    const controller = this.workspaceController;
    const context = this.resultReportContext(report);
    if (!context) throw new Error("This report is unavailable in the current conversation.");
    const bytes = await this.resultReports.load(report);
    await openReceivedReport(report, bytes, () => {
      if (controller !== this.workspaceController || JSON.stringify(this.resultReportContext(report)) !== JSON.stringify(context)) {
        throw new Error("Report authorization was retired.");
      }
    });
  };

  prepareMessageSpeech(model: MessageSpeechRequest["model"]): Promise<void> {
    const conversationId = this.workspaceController?.getViewSnapshot().activeConversationId;
    if (!conversationId || !this.workspaceController) return Promise.reject(new Error("Connect to your computer to prepare speech."));
    return this.workspaceController.prepareMessageSpeech(conversationId, model);
  }

  /** Reads the host voice setup; `install` asks the host to download its built-in voice for this model. */
  ensureHostVoice(model: MessageSpeechRequest["model"], install: boolean): Promise<MessageSpeechVoiceStatus> {
    const conversationId = this.workspaceController?.getViewSnapshot().activeConversationId;
    if (!conversationId || !this.workspaceController) return Promise.reject(new Error("Connect to your computer to set up its voice."));
    return this.workspaceController.ensureMessageSpeechVoice(conversationId, model, install);
  }

  async nativeVoiceRoute() {
    const host = this.enrolledHost;
    if (!host) throw new Error("Connect to your host before calling.");
    const { peerId, avenueId } = await this.plane.voicePeer(host.hostDeviceId);
    if (host.hostDeviceId !== this.enrolledHost?.hostDeviceId) throw new Error("Call host changed.");
    return { peerId, avenueId };
  }

  setVoiceCallPartialListener(listener?: (callId: string, text: string) => void): void {
    this.voiceCallPartialListener = listener;
  }

  controlVoiceCall(request: import("@assistant/core/conversation").VoiceCallRequest): Promise<import("@assistant/core/conversation").VoiceCallState> {
    if (!this.workspaceController) return Promise.reject(new Error("Connect to your computer to start a call."));
    if (request.action === "start") this.activeVoiceCallId = request.callId;
    if (request.action === "stop" && this.activeVoiceCallId === request.callId) this.activeVoiceCallId = undefined;
    return this.workspaceController.controlVoiceCall(request).then((state) => {
      if (!state.active && this.activeVoiceCallId === request.callId) this.activeVoiceCallId = undefined;
      return state;
    }, (error) => {
      if (request.action === "start" && this.activeVoiceCallId === request.callId) this.activeVoiceCallId = undefined;
      throw error;
    });
  }

  loadMessageSpeech(messageId: string, model: MessageSpeechRequest["model"], speed: number, signal: AbortSignal, range?: MessageSpeechRequest["range"]): Promise<Uint8Array<ArrayBuffer>> {
    return this.messageSpeech.load(messageId, model, speed, signal, range);
  }

  /** In-call Pocket PCM. A returned WAV is the one whole-file fallback, never mixed with PCM. */
  async streamCallSpeech(messageId: string, model: MessageSpeechRequest["model"], speed: number, signal: AbortSignal,
    range: MessageSpeechRequest["range"] | undefined,
    output: { append(pcm: Uint8Array): void; wav(bytes: Uint8Array): Promise<void>; complete(): void }): Promise<void> {
    const callId = this.activeVoiceCallId;
    if (!callId) throw new Error("Call speech requires an active call.");
    const delivered = await this.messageSpeech.stream(messageId, model, speed, signal, range, callId, pcm => output.append(pcm));
    if (delivered instanceof Uint8Array) await output.wav(delivered);
    else output.complete();
  }

  private async messageSpeechContext(messageId: string, model: MessageSpeechRequest["model"], speed: number, range?: MessageSpeechRequest["range"]): Promise<MessageSpeechContext | undefined> {
    const host = this.enrolledHost, visible = this.visibleReplies(Boolean(this.activeVoiceCallId));
    const message = visible?.messages.find(value => value.messageId === messageId);
    if (!host?.hostEpoch || !visible || !message || message.role === "user" || (!range && message.status !== "final")
      || ["error", "cancelled"].includes(message.status)) return undefined;
    const text = message.text;
    if (range && (range.start >= range.end || range.end > text.length)) return undefined;
    const selected = range ? text.slice(range.start, range.end) : text;
    if (!selected.trim()) return undefined;
    const textDigest = await speechDigest(new TextEncoder().encode(selected));
    return { accountId: this.accountId, hostDeviceId: host.hostDeviceId, hostEpoch: host.hostEpoch,
      request: { conversationId: visible.conversationId, messageId, model, speed, textDigest, ...(range ? { range } : {}) } };
  }

  private resultReportContext(report: MarkdownReport): ResultReportContext | undefined {
    const host = this.enrolledHost, visible = this.visibleReplies();
    if (!host?.hostEpoch || !visible) return undefined;
    for (const message of visible.messages) for (const part of message.parts) {
      if ((part.kind === "text" || part.kind === "tool") && part.resultReports?.some((result) => result.assetId === report.assetId
        && result.byteLength === report.byteLength && result.title === report.title)) {
        return { accountId: this.accountId, hostDeviceId: host.hostDeviceId, hostEpoch: host.hostEpoch,
          request: { conversationId: visible.conversationId, messageId: message.messageId, partId: part.partId, report } };
      }
    }
    return undefined;
  }

  private resultImageContext(image: ToolResultImage): ResultMediaContext | undefined {
    const host = this.enrolledHost, visible = this.visibleReplies();
    if (!host?.hostEpoch || !visible) return undefined;
    for (const message of visible.messages) for (const part of message.parts) {
      if (part.kind === "tool" && part.resultImages?.some((result) => result.assetId === image.assetId
        && result.mimeType === image.mimeType && result.byteLength === image.byteLength)) {
        return { accountId: this.accountId, hostDeviceId: host.hostDeviceId, hostEpoch: host.hostEpoch,
          request: { conversationId: visible.conversationId, messageId: message.messageId, toolCallId: part.toolCallId, image } };
      }
    }
    return undefined;
  }

  private configureWorkspaceController(): boolean {
    const enrolledHost = this.enrolledHost;
    const identity = this.deviceIdentity;
    emitDeviceDebugEvent("conversation-trace", {
      traceKind: "workspace-controller-configure",
      errorCode: !enrolledHost ? "host-missing" : !identity ? "identity-missing"
        : !enrolledHost.enrollmentEpoch ? "enrollment-epoch-missing"
        : !enrolledHost.hostEpoch ? "host-epoch-missing"
        : !enrolledHost.workspaceProtocolVersions?.includes(ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION)
          ? "workspace-protocol-unsupported" : "ready",
    });
    if (
      !enrolledHost
      || !identity
      || !supportsWorkspaceEnrollment(enrolledHost)
    ) {
      this.workspaceUnsubscribe?.();
      this.workspaceUnsubscribe = undefined;
      this.messageSpeech.close();
      this.resultReports.close();
      this.resultMedia.close();
      this.workspaceController?.cancelPendingResultRequests();
      this.workspaceController = undefined;
      this.workspaceStatus = enrolledHost ? "error" : "offline";
      if (enrolledHost) {
        this.connectionMessage =
          "This Assistant host does not support synchronized conversations.";
      }
      return false;
    }
    if (this.workspaceController) return true;
    const controller = new ConversationWorkspaceController({
      replication: this.replication,
      identity,
      hostDeviceId: enrolledHost.hostDeviceId,
      hostSigningPublicKey: enrolledHost.hostSigningPublicKey,
      pairingEpoch: enrolledHost.enrollmentEpoch,
      hostEpoch: enrolledHost.hostEpoch,
      transport: {
        send: async (envelope) => {
          emitE2eEvent("workspace-envelope-trace", {
            direction: "client-to-host",
            payloadKind: envelope.payload.kind,
            phase: "dispatch",
          });
          try {
            if (this.hostAccessRevoked) throw new Error(DEVICE_ACCESS_REVOKED);
            await this.plane.sendConversationWorkspaceEnvelope(envelope);
          } catch (error) {
            emitDeviceDebugEvent("conversation-trace", {
              traceKind: "workspace-send-failed",
              workspaceKind: envelope.payload.kind,
              errorCode: deviceDebugErrorCode(error),
              diagnosticTerms: deviceDebugErrorTerms(error),
            });
            throw error;
          }
          emitE2eEvent("workspace-envelope-trace", {
            direction: "client-to-host",
            payloadKind: envelope.payload.kind,
            phase: "accepted",
          });
        },
      },
      store: this.workspaceIntentToHydrate
        ? new InMemoryConversationWorkspaceClientStore(this.workspaceIntentToHydrate)
        : undefined,
      onVoiceCallPartial: (callId, text) => this.voiceCallPartialListener?.(callId, text),
      ...(hasMobileConversationWorkspaceStore() ? {
        persistClientIntent: async ({ intent }) => {
          const result = await saveMobileConversationWorkspaceIntent(
            enrolledHost.hostDeviceId,
            enrolledHost.hostEpoch,
            intent,
          );
          if (!result?.stored) {
            throw new Error("Drafts and queued conversation commands could not be saved on this device.");
          }
        },
      } : {}),
    });
    this.workspaceIntentToHydrate = undefined;
    this.workspaceController = controller;
    void this.refreshFromLog();
    this.workspaceStatus = "syncing";
    this.workspaceUnsubscribe = controller.subscribe((change) => {
      this.notify();
      if (change.kind === "stream" && isDeviceDebugEnabled()) {
        const activeConversationId = controller.getSnapshot().activeConversationId;
        const activeStream = activeConversationId
          ? controller.getSnapshot().projections[activeConversationId]?.streaming.at(-1)
          : undefined;
        if (activeStream) {
          emitDeviceDebugEvent("conversation-trace", {
            traceKind: "stream-delta-projected",
            streamSequence: String(activeStream.throughSequence),
            textLength: String(activeStream.text.length),
          });
        }
      } else {
        this.scheduleWorkspacePersistence();
      }
    });
    return true;
  }

  /**
   * The computer refused this phone after sync had already started beside the
   * enrollment refresh. What the phone saved stays; nothing more is asked for
   * until the computer accepts it again.
   */
  private stopRevokedWorkspace(): void {
    this.hostAccessRevoked = true;
    this.enrollmentStatus = "error";
    this.workspaceStatus = "error";
    this.workspaceController?.cancelPendingResultRequests();
  }

  private synchronizeWorkspace(): Promise<void> {
    if (!this.workspaceController || this.hostAccessRevoked) return Promise.resolve();
    if (this.workspaceSyncPromise) return this.workspaceSyncPromise;
    const sync = this.performWorkspaceSync().finally(() => {
      if (this.workspaceSyncPromise === sync) {
        this.workspaceSyncPromise = undefined;
      }
    });
    this.workspaceSyncPromise = sync;
    return sync;
  }

  private async performWorkspaceSync(): Promise<void> {
    const controller = this.workspaceController;
    if (!controller) return;
    if (!enrolledConversationHosts(this.plane.getSnapshot(), this.enrolledHost?.hostDeviceId).length) {
      this.workspaceStatus = "offline";
      this.notify();
      return;
    }
    this.workspaceStatus = "syncing";
    this.notify();
    try {
      await this.refreshFromLog();
      await this.syncWarmHistory(controller);
      await controller.flushOutbox();
      await controller.renewActiveConversationSubscription();
      if (this.hostAccessRevoked) return;
      this.workspaceStatus = "current";
      emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-workspace-current" });
      this.notify();
    } catch (error) {
      if (this.hostAccessRevoked) return;
      const routeUnavailable = isConversationRouteUnavailable(error);
      this.workspaceStatus = routeUnavailable ? "offline" : "error";
      this.connectionMessage = routeUnavailable
        ? "Conversation changes are saved on this device until the host is reachable."
        : "Your computer did not answer. Conversation changes are saved on this device.";
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "workspace-sync-failed",
        errorCode: deviceDebugErrorCode(error),
        diagnosticTerms: deviceDebugErrorTerms(error),
      });
      void error;
      this.notify();
    }
  }

  /**
   * Browser-only: pull the newest turns from the enrolled host into a FIFO
   * warm cache. Phones keep using the native replica instead.
   */
  private async syncWarmHistory(controller: ConversationWorkspaceController): Promise<void> {
    if (this.history || isNativeShell()) return;
    const host = this.enrolledHost;
    if (!host?.hostEpoch) return;
    if (this.warmHistorySyncPromise) {
      // The answer on its way may predate the change that asked for this one.
      this.warmHistoryStale = true;
      return this.warmHistorySyncPromise;
    }
    this.warmHistoryStale = false;
    const conversationId = mainThreadId(DEFAULT_AGENT_ID);
    const work = (async () => {
      // Listens before it asks, so a reply that lands in between is not missed.
      if (this.deviceIdentity) await this.openControllerTurns(host, this.deviceIdentity);
      const messages = await controller.requestRecentHistory(conversationId, WARM_HISTORY_MAX_TURNS);
      for (const message of messages) {
        if (message.role === "assistant" && message.runId && message.status !== "streaming") this.sentRunIds.delete(message.runId);
      }
      const transcript = transcriptFromWarmTurns(conversationId, messages, this.sentRunIds);
      this.warmTranscript = transcript;
      writeCachedTranscript(this.accountId, {
        conversationId,
        transcript,
        viewingDeviceId: this.deviceIdentity?.deviceId ?? null,
      });
      const thread = logConversation(conversationId, transcript, {
        hostDeviceId: host.hostDeviceId,
        hostEpoch: host.hostEpoch,
      });
      controller.store.setConversations([thread]);
      if (!controller.getSnapshot().activeConversationId) {
        await controller.selectConversation(conversationId).catch(() => undefined);
      }
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "warm-history-synced",
        textLength: String(messages.length),
      });
      this.notify();
    })().catch((error) => {
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "warm-history-sync-failed",
        errorCode: deviceDebugErrorCode(error),
        diagnosticTerms: deviceDebugErrorTerms(error),
      });
    }).finally(() => {
      if (this.warmHistorySyncPromise !== work) return;
      this.warmHistorySyncPromise = undefined;
      if (this.warmHistoryStale && this.workspaceController === controller) void this.syncWarmHistory(controller);
    });
    this.warmHistorySyncPromise = work;
    await work;
  }

  private effectiveWorkspaceStatus(): MobileMeshView["workspaceStatus"] {
    if (!this.workspaceController) return this.workspaceStatus;
    const hostOnline = enrolledConversationHosts(
      this.plane.getSnapshot(),
      this.enrolledHost?.hostDeviceId,
    ).some((device) => device.deviceId === this.enrolledHost?.hostDeviceId);
    if (!hostOnline) return "offline";
    return this.workspaceStatus;
  }

  private requireWorkspaceController(): ConversationWorkspaceController {
    if (!this.workspaceController) {
      throw new Error(
        "Your Assistant host is not connected yet.",
      );
    }
    return this.workspaceController;
  }

  /** Writes a draft or queued command still waiting on its save timer. */
  private readonly flushPendingWorkspaceIntent = (): void => {
    if (!this.workspacePersistenceTimer) return;
    clearTimeout(this.workspacePersistenceTimer);
    this.workspacePersistenceTimer = undefined;
    this.persistWorkspaceIntent();
  };

  private readonly signalActivity = (): void => {
    if (this.enrolledHost) this.plane.signalActivity(this.enrolledHost.hostDeviceId);
  };

  private readonly flushWhenHidden = (): void => {
    if (globalThis.document?.visibilityState === "hidden") this.flushPendingWorkspaceIntent();
  };

  private scheduleWorkspacePersistence(): void {
    if (this.workspacePersistenceTimer) clearTimeout(this.workspacePersistenceTimer);
    this.workspacePersistenceTimer = setTimeout(() => {
      this.workspacePersistenceTimer = undefined;
      this.persistWorkspaceIntent();
    }, 250);
  }

  private persistWorkspaceIntent(): void {
    const controller = this.workspaceController;
    const enrolledHost = this.enrolledHost;
    if (!controller || !enrolledHost?.hostEpoch) return;
    const intent = controller.store.intentSnapshot();
    const encodedIntent = JSON.stringify(intent);
    this.workspacePersistenceChain = this.workspacePersistenceChain
      .catch(() => undefined)
      .then(async () => {
        if (encodedIntent === this.lastPersistedWorkspaceIntent) return;
        if (!hasMobileConversationWorkspaceStore()) {
          this.lastPersistedWorkspaceIntent = encodedIntent;
          return;
        }
        const result = await saveMobileConversationWorkspaceIntent(
          enrolledHost.hostDeviceId,
          enrolledHost.hostEpoch,
          intent,
        );
        if (!result?.stored) {
          throw new Error("workspace-intent-not-stored");
        }
        this.lastPersistedWorkspaceIntent = encodedIntent;
      })
      .catch(() => {
        this.workspaceStatus = "error";
        this.connectionMessage =
          "Drafts and queued conversation commands could not be saved on this device.";
        this.notify();
      });
  }

  private async flushDueOutbox(): Promise<void> {
    const controller = this.workspaceController;
    const enrolledHostId = this.enrolledHost?.hostDeviceId;
    if (
      controller
      && enrolledHostId
      && enrolledConversationHosts(this.plane.getSnapshot(), enrolledHostId)
        .some((device) => device.deviceId === enrolledHostId)
    ) {
      await controller.flushOutbox({ minimumRetryDelayMs: WORKSPACE_OUTBOX_RETRY_MS });
      if (this.workspaceStatus === "error") await this.synchronizeWorkspace();
    }
  }

  private notify(): void {
    this.invalidateView();
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function isConversationRouteUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("not currently routable")
    || message.includes("no openrtc route")
    || message.includes("no public connection")
    || message.includes("has no direct authorized route")
    || (message.startsWith("[openrtc] peer") && message.includes("is not connected"))
    || message === "not found";
}

function allConversationHosts(snapshot: BrowserMeshSnapshot): BrowserMeshSnapshot["connectedDevices"] {
  return snapshot.conversationHosts
    ?? snapshot.connectedDevices.filter((device) =>
      device.capabilities.some((capability) => capability.id === "assistant.conversation.v1")
    );
}

function allSelectableConversationHosts(snapshot: BrowserMeshSnapshot): BrowserMeshSnapshot["connectedDevices"] {
  const hosts = new Map<string, BrowserMeshSnapshot["connectedDevices"][number]>();
  for (const device of allConversationHosts(snapshot)) {
    hosts.set(device.deviceId, device);
  }
  for (const candidate of snapshot.conversationHostCandidates ?? []) {
    if (
      !hosts.has(candidate.deviceId)
      && candidate.capabilities.some((capability) => capability.id === "assistant.conversation.v1")
    ) {
      hosts.set(candidate.deviceId, candidate);
    }
  }
  return [...hosts.values()];
}

function enrolledConversationHosts(
  snapshot: BrowserMeshSnapshot,
  enrolledHostDeviceId?: string,
): BrowserMeshSnapshot["connectedDevices"] {
  if (!enrolledHostDeviceId) return [];
  return allConversationHosts(snapshot)
    .filter((device) => device.deviceId === enrolledHostDeviceId);
}

export function mobileMeshConfigFromEnv(
  runtimeE2eConfig?: {
    deviceId: string;
    displayName: string;
    role: "primary" | "secondary";
    phase: "initial" | "catchup";
    runConversationProbe: boolean;
  },
  auth?: AssistantOpenRtcAuth,
  principalId?: string,
): MobileBrowserMeshConfig | null {
  const resolvedAuth = auth && principalId
    ? { auth, principalId }
    : testOnlyAuth();
  if (!resolvedAuth) return null;
  const useSdkDeviceIdentity = !(runtimeE2eConfig?.deviceId ?? import.meta.env.VITE_OPENRTC_DEVICE_ID);
  const resolved = assistantBrowserOpenRtcConfigFromEnv({
    role: "mobile",
    deferDeviceId: useSdkDeviceIdentity,
    auth: resolvedAuth.auth,
    principalId: resolvedAuth.principalId,
    env: {
      VITE_OPENRTC_API_KEY: import.meta.env.VITE_OPENRTC_API_KEY,
      VITE_OPENRTC_RUNTIME: import.meta.env.VITE_OPENRTC_RUNTIME,
      VITE_OPENRTC_DEVICE_ID:
        runtimeE2eConfig?.deviceId ?? import.meta.env.VITE_OPENRTC_DEVICE_ID,
      VITE_OPENRTC_DEVICE_NAME:
        runtimeE2eConfig?.displayName ?? import.meta.env.VITE_OPENRTC_DEVICE_NAME,
    },
  });
  return resolved
    ? {
        ...resolved,
        useSdkDeviceIdentity,
        auth: resolvedAuth.auth,
        principalId: resolvedAuth.principalId,
        e2eRole: runtimeE2eConfig?.role,
        e2ePhase: runtimeE2eConfig?.phase,
      }
    : null;
}

export type ReplicatedHistoryView = Pick<MobileHistoryReplication, "transcript" | "subscribe"> & { viewingDeviceId: string };

export function createMobileBrowserMeshChatFromEnv(
  runtimeE2eConfig?: {
    deviceId: string;
    displayName: string;
    role: "primary" | "secondary";
    phase: "initial" | "catchup";
    runConversationProbe: boolean;
  },
  auth?: AssistantOpenRtcAuth,
  principalId?: string,
  clientFactory?: OpenRtcClientFactory,
): MobileBrowserMeshChat | null {
  const config = mobileMeshConfigFromEnv(
    runtimeE2eConfig,
    auth,
    principalId,
  );
  const replicatedHistory = hasNativeMobileConversationWorkspaceStore()
    ? { invoke: (request: NativeReplicaRequest) => invoke("assistant_mobile_history_replica", { request }) }
    : undefined;
  return config ? new MobileBrowserMeshChat({ ...config, clientFactory, replicatedHistory }) : null;
}

function supportsWorkspaceEnrollment(host: EnrolledHost): boolean {
  return Boolean(host.enrollmentEpoch && host.hostEpoch
    && host.workspaceProtocolVersions?.includes(ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION));
}

function testOnlyAuth(): { auth: AssistantOpenRtcAuth; principalId: string } | undefined {
  return import.meta.env.MODE === "test"
    ? {
        principalId: "assistant-test-user",
        auth: { getAssertion: async () => "assistant-test-assertion" },
      }
    : undefined;
}
