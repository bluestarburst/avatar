import { accountDeviceNotice, HostUpdatesSettings, AssistantCallPanel, ChatDiagnosticsBar, reachableDeviceIds, resolveChatDiagnostics, useAccountDeviceLedger, useForgottenDevices, useModelConfigs, useProfileTemplates } from "@assistant/ui";
import { lastAccountEntitlementDenial, subscribeAccountEntitlementDenial } from "@assistant/core/auth";
import { callVoiceModel, createMobileVoiceCall } from "./mobileVoiceCall.js";
import { isNativeShell } from "./nativeShell.js";
import { createCallAudio, readLockKeepsCall, writeLockKeepsCall } from "./callAudio.js";
import { ResponseSpeech, type SpeechSentence } from "@assistant/core/browser";
import { agreePartial, CallSpeechQueue, type PartialTranscript } from "@assistant/core/conversation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode, type UIEvent } from "react";
import { ChevronDown, ChevronLeft, Search, Settings2, ShieldCheck, X } from "lucide-react";
import IceCreamHarness from "@assistant/beautiful-ui/site/IceCreamHarness";
import type { ToolResultImageLoader } from "@assistant/beautiful-ui/primitives/useToolResultImages";
import { BeautifulMessage, type BeautifulMessageMetrics, type MessageFailure } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { VoiceCallMarker } from "@assistant/beautiful-ui/site/VoiceCallMarker";
import { voiceCallItems, voiceCallOf, withVoiceCalls } from "@assistant/beautiful-ui/site/voiceCalls";
import { AgentDirectory, agentStatus, type AgentDelivery, type AgentRecipient } from "@assistant/beautiful-ui/site/AgentMessageMarker";
import {
  isBookkeepingRow,
  TranscriptItemView,
  withoutBookkeepingRows,
  toBeautifulMessage,
  useDivergenceSelection,
  useRegenerate,
  withFailuresOnPrompts,
  type ReplicatedMessageLike,
  type TranscriptItem,
} from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { FloatingAgentScreen } from "@assistant/beautiful-ui/site/FloatingAgentScreen";
import ThinkingState from "@assistant/beautiful-ui/primitives/ThinkingState";
import { LiveSelectionActions } from "@assistant/beautiful-ui/primitives/SelectionActions";
import { selectionActionDraft, useTranscriptSelection } from "@assistant/beautiful-ui/site/useTranscriptSelection";
import { LivePromptBar } from "@assistant/beautiful-ui/primitives/LivePromptBar";
import { useVoiceErrorNotice } from "@assistant/beautiful-ui/primitives/VoiceErrorNotice";
import ApprovalCard from "@assistant/beautiful-ui/primitives/ApprovalCard";
import { DockedApprovalPrompt } from "@assistant/beautiful-ui/site/BeautifulApprovalPrompt";
import { findLatestPendingApprovalPrompt } from "@assistant/beautiful-ui/site/parseApprovalPrompt";
import { AssistantChatStage } from "@assistant/beautiful-ui/site/AssistantChatStage";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import {
  AppearanceSettings,
  getChatDiagnosticsPreference,
  subscribeChatDiagnostics,
  SettingsLayout,
  buildAvatarSettingsDestinations,
  SelectControl,
  ToggleField,
  SettingsRow,
  SettingsSection,
  Button,
  ConversationEmptyState,
  ConversationHeader,
  ConversationStateNotice,
  Input,
  Sheet,
  Textarea,
  type ConversationNoticeState,
  type ConversationPart,
  type ConversationSyncState,
  deterministicConversationTitle,
  useReplicatedTranscript,
} from "@assistant/ui";
import { OnDeviceModelSettings } from "./OnDeviceModelSettings.js";
import { createOnDeviceModelClient } from "./onDeviceModel.js";
import {
  EMPTY_MOBILE_ROLE_ROUTING,
  type MobileRoleRoutingStorage,
} from "./mobileRoleRouting.js";
import { roleRoutingConfigurationSchema } from "@assistant/core/harness-fleet";
import { ControllerOnboarding } from "./components/ControllerOnboarding.js";
import { useControllerOnboarding } from "./onboarding/useControllerOnboarding.js";
import { createMobileControllerSurface } from "./controllerSurfaceAdapter.js";
import {
  KITTEN_TTS_MODEL,
  LocalTtsEngine,
  isAgentScreenFrameVisible,
  type BrowserMeshSnapshot,
  type OpenRtcClientFactory,
  type KittenVoice,
  type LocalTtsState,
  type TtsModelId,
  type AgentScreenFrame,
  type BrowserAccountDevice,
} from "@assistant/core/browser";
import type {
  CanonicalConversationMessage,
  ConversationWorkspaceClientSnapshot,
  MemoryControlResult,
  MemoryRecordSummary,
  ApprovalChoice,
} from "@assistant/core/conversation";
import { DEFAULT_AGENT_ID, mainThreadId, transcriptMessages, withLiveReplies, type ReplicatedTranscript } from "@assistant/core/conversation";
import type { AssistantOpenRtcSession } from "@assistant/core/auth";
import { hostedAccountPlatform, setAccountDeviceProfile } from "@assistant/core/auth";
import { visibleConversationMessages, type MessageSpeechVoiceStatus } from "@assistant/core/conversation";
import { emitE2eEvent, isE2eEnabled } from "./e2e.js";
import { MobileFileActions } from "./fileActions.js";
import { ConnectionProgress, connectionProgress, useSteadyProgress } from "./connectionProgress.js";
import { ARRIVED_AFTER_MS, glideFrom, MESSAGE_ENTER_CLASS, useMessageEntrances, visibleMessageIds } from "./messageMotion.js";
import { createMobileBrowserMeshChatFromEnv, type MobileBrowserMeshChat } from "./browserMeshChat.js";
import { deviceDebugErrorCode, emitDeviceDebugEvent } from "./deviceDebug.js";
import { initialMobileUiState, projectMobileUiFromMesh, type MobileUiState } from "./uiState.js";
import { checkPocketResources, clientVoiceReference, preparePlaybackOutput, saveClientVoiceReference } from "./clientTts.js";
import { MobileLocalSpeechEngine } from "./localSpeechEngine.js";
import { WARM_HISTORY_MAX_TURNS } from "./warmHistory.js";
import { readCachedTranscript, writeCachedTranscript } from "./transcriptCache.js";
import { useMobileKeyboardViewport } from "./useMobileKeyboardViewport.js";
import type { HarnessDescriptor } from "@assistant/core/harness-fleet";
import { ProfilesSettings } from "./settings/ProfilesSettings.js";
import { DevicesSettings } from "./settings/DevicesSettings.js";
import type { MobileE2eRuntimeConfig } from "./runtimeE2eConfig.js";
import { EMPTY_HARNESS_FLEET_PROJECTION, hermesJobHasNonPromptSource, type DeviceLocalRuntimeProjection, type DeviceModelCatalog, type HarnessFleetProjection, type HermesJob } from "@assistant/core/harness-fleet";

const EMPTY_MOBILE_MESH_VIEW: BrowserMeshSnapshot & {
  selectedDeviceId?: string;
  messages: [];
  enrolledHostDeviceId?: string;
  enrollmentStatus: "unenrolled";
  connectionMessage?: string;
  approvals: [];
  workspaceStatus: "offline";
  harnessFleet: HarnessFleetProjection;
  selectedHarnessId?: string;
  harnessPendingActions: string[];
  hostModelCatalog?: DeviceModelCatalog;
} = {
  localDevice: { deviceId: "mobile-unconfigured", displayName: "Mobile", platform: "browser", arch: "unknown", hostname: "mobile", trust: "paired", lastSeenAt: new Date(0).toISOString(), capabilities: [] },
  connectedDevices: [],
  llmDevices: [],
  selectedDeviceId: undefined,
  messages: [],
  enrollmentStatus: "unenrolled",
  approvals: [],
  workspaceStatus: "offline",
  harnessFleet: EMPTY_HARNESS_FLEET_PROJECTION,
  harnessPendingActions: [],
};

const subscribeNoop = (): (() => void) => () => undefined;
const getEmptyMobileMeshView = () => EMPTY_MOBILE_MESH_VIEW;
const TEST_ONLY_AUTH_SESSION: AssistantOpenRtcSession = {
  account: { uid: "assistant-test-user", email: "test@example.com", displayName: "Test" },
  principalId: "assistant-test-user",
  auth: { getAssertion: async () => "assistant-test-assertion" },
};

export function MobileApp({
  runtimeE2eConfig,
  authSession = testOnlyAuthSession(),
  accountControl,
  clientFactory,
  nativeSpeechAvailable = true,
}: {
  runtimeE2eConfig?: MobileE2eRuntimeConfig;
  authSession?: AssistantOpenRtcSession;
  accountControl?: ReactNode;
  clientFactory?: OpenRtcClientFactory;
  nativeSpeechAvailable?: boolean;
} = {}) {
  const [state, setState] = useState<MobileUiState>({ ...initialMobileUiState });
  const [deviceSettingsOpen, setDeviceSettingsOpen] = useState(false);
  // Whether the visible specialist has no model config to run from; Avatar never does.
  const [profileModelMissing, setProfileModelMissing] = useState(false);
  /** Typed before the Assistant thread is open; there is nowhere to save it yet. */
  const [unsentDraft, setUnsentDraft] = useState("");
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [workspaceActionError, setWorkspaceActionError] = useState("");
  const [dismissedApprovalPromptIds, setDismissedApprovalPromptIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingPromptCount, setPendingPromptCount] = useState(0);
  const [speechPhase, setSpeechPhase] = useState<"idle" | "preparing" | "recording" | "transcribing" | "error">("idle");
  const [partial, setPartial] = useState<PartialTranscript>();
  const partialRef = useRef<PartialTranscript | undefined>(undefined);
  function showPartial(text?: string): void {
    if (!text?.trim()) {
      partialRef.current = undefined;
      setPartial(undefined);
      return;
    }
    partialRef.current = agreePartial(partialRef.current?.text, text);
    setPartial(partialRef.current);
  }
  const [ttsVoice, setTtsVoice] = useState<KittenVoice>(() => readStoredVoice() ?? "Jasper");
  const [ttsModel, setTtsModel] = useState<TtsModelId>(() => {
    const selected = readStoredText("assistant.tts.clientModel");
    if (selected === "pocket" || selected === "kitten" || selected === "kokoro") return selected;
    return readStoredText("assistant.tts.model") === "pocket" ? "pocket" : "kokoro";
  });
  const [ttsSource, setTtsSource] = useState<"device" | "host">(() => readStoredText("assistant.tts.source") === "host" ? "host" : "device");
  const [ttsHostModel, setTtsHostModel] = useState<"omnivoice" | "pocket">(() => readStoredText("assistant.tts.hostModel") === "omnivoice" ? "omnivoice" : "pocket");
  const [ttsSpeed, setTtsSpeed] = useState(() => readStoredNumber("assistant.tts.speed", 1));
  const [ttsAutoRead, setTtsAutoRead] = useState(() => readStoredText("assistant.tts.autoRead") === "true");
  const [ttsState, setTtsState] = useState<LocalTtsState>({ phase: "idle", message: "Local speech playback is off." });
  const [speakingMessageId, setSpeakingMessageId] = useState<string>();
  const [meshChat] = useState<MobileBrowserMeshChat | null>(() =>
    createMobileBrowserMeshChatFromEnv(
      runtimeE2eConfig,
      authSession?.auth,
      authSession?.principalId,
      clientFactory,
    ));
  const assistantSelectionRef = useRef<string | undefined>(undefined);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  useMobileKeyboardViewport(viewportRef);
  const meshView = useSyncExternalStore(meshChat?.subscribe ?? subscribeNoop, meshChat?.getSnapshot ?? getEmptyMobileMeshView, meshChat?.getSnapshot ?? getEmptyMobileMeshView);
  setAccountDeviceProfile({ name: meshView.localDevice?.displayName || "This device", platform: hostedAccountPlatform() });
  const [forgottenDevices, forgetDevices] = useForgottenDevices(meshView);
  async function removeOfflineDevice(deviceId: string) {
    const current = meshChat?.getSnapshot();
    const device = current?.accountDevices?.find(entry => entry.deviceId === deviceId);
    if (!current || !device || deviceId === current.localDevice?.deviceId) {
      throw new Error("Only offline devices can be removed.");
    }
    const reachable = reachableDeviceIds(current);
    if (reachable.has(device.deviceId) || reachable.has(device.openRtcDeviceId)) {
      throw new Error("Only offline devices can be removed.");
    }
    forgetDevices([device.deviceId, device.openRtcDeviceId]);
  }
  const meshChatRef = useRef<MobileBrowserMeshChat | null>(meshChat);
  const speechEngineRef = useRef(new MobileLocalSpeechEngine());
  useEffect(() => {
    const engine = speechEngineRef.current;
    engine.onPartial = text => showPartial(text);
    return () => { engine.onPartial = undefined; };
  }, []);
  const ttsEngineRef = useRef(new LocalTtsEngine(undefined, {
    checkPocketResources,
    prepareOutput: () => preparePlaybackOutput(voiceCall.getSnapshot().active),
  }));
  const callContextRef = useRef("");
  const callModelRef = useRef<"pocket" | "omnivoice">("pocket");
  const [voiceCall] = useState(() => createMobileVoiceCall({
    control: request => {
      if (!meshChatRef.current) return Promise.reject(new Error("Connect to your computer to start a call."));
      return meshChatRef.current.controlVoiceCall(request);
    },
    createAudio: () => createCallAudio(async () => {
      if (!meshChatRef.current) throw new Error("Connect to your voice host.");
      return meshChatRef.current.nativeVoiceRoute();
    }),
    stopSpeech: () => stopSpeaking(),
    onFloor: floor => {
      if (floor !== "stop") { ttsEngineRef.current.setFloor(floor); return; }
      const clause = playingCallClause.current;
      const heard = clause && responseSpeechRef.current.heard(ttsEngineRef.current.heardFraction(clause.text.length));
      playingCallRequest.current = undefined; // This answer replaces the usual end-of-playback one.
      void voiceCall.setPlaying(false, { heard });
      stopSpeaking();
    },
  }));
  const callState = useSyncExternalStore(voiceCall.subscribe, voiceCall.getSnapshot);
  const voiceError = useVoiceErrorNotice(callState.error);
  useEffect(() => {
    meshChat?.setVoiceCallPartialListener((callId, text) => voiceCall.applyPartial(callId, text));
    return () => { meshChat?.setVoiceCallPartialListener(undefined); };
  }, [meshChat, voiceCall]);
  const [clientReferenceName, setClientReferenceName] = useState("None yet");
  const clientReferenceLoadRef = useRef<Promise<void> | undefined>(undefined);
  useEffect(() => {
    clientReferenceLoadRef.current = clientVoiceReference().then(async reference => {
      if (reference) {
        await ttsEngineRef.current.setPocketReference(reference);
        setClientReferenceName(reference.name || "Imported voice");
      }
    }).catch(() => { setTtsState({ phase: "error", message: "Your saved voice reference could not be loaded. Import it again." }); });
  }, []);
  async function changeClientReference(reference?: File): Promise<void> {
    try {
      await clientReferenceLoadRef.current;
      await saveClientVoiceReference(reference);
      await ttsEngineRef.current.setPocketReference(reference);
      setClientReferenceName(reference?.name || "None yet");
      setTtsState({ phase: "idle", message: reference ? "Reference saved. Pocket TTS will prepare it when you play a reply." : "Reference removed. Pocket TTS on this device needs one; Kokoro and Host speech do not." });
    } catch (error) { setTtsState({ phase: "error", message: error instanceof Error ? error.message : "Could not save the reference voice." }); }
  }
  async function previewClientVoice(): Promise<void> {
    try {
      await clientReferenceLoadRef.current;
      await ttsEngineRef.current.play("Hey! I'm ready to read your replies on this device.", "Jasper", ttsSpeed, ttsModel);
    } catch (error) { setTtsState({ phase: "error", message: error instanceof Error ? error.message : "Could not play the reference voice." }); }
  }
  async function prepareClientVoice(): Promise<void> {
    try {
      await clientReferenceLoadRef.current;
      await ttsEngineRef.current.prepare(ttsModel);
    } catch (error) { setTtsState({ phase: "error", message: error instanceof Error ? error.message : "Could not prepare speech on this device." }); }
  }
  const speechRequestRef = useRef(0);
  const playingCallRequest = useRef<number | undefined>(undefined);
  const playingCallClause = useRef<SpeechSentence | undefined>(undefined);
  const speechContextRef = useRef("");
  const hostVoiceWarmRef = useRef<{ key: string; work: Promise<void>; readyAt?: number } | undefined>(undefined);
  const upcomingSpeech = useRef(new WeakMap<SpeechSentence, Promise<Uint8Array<ArrayBuffer>> | CallSpeechQueue>());
  const responseSpeechRef = useRef(new ResponseSpeech(
    message => speakMessage(message.messageId, message.text, message),
    async () => {
      try {
        const settings = ttsSettingsRef.current;
        // A confirmed call start already prepared this exact voice on the host.
        if (voiceCall.getSnapshot().active) return;
        if (settings.source === "host") {
          if (!meshChatRef.current) throw new Error("Connect to your computer to prepare speech.");
          const model = settings.hostModel;
          const key = [speechContextRef.current, model].join(":");
          let warm = hostVoiceWarmRef.current;
          if (!warm || warm.key !== key || (warm.readyAt && Date.now() - warm.readyAt > 240_000)) {
            const entry = { key, work: Promise.resolve(), readyAt: undefined as number | undefined };
            const mesh = meshChatRef.current;
            entry.work = mesh.ensureHostVoice(model, true).catch(() => undefined).then(status => {
              // Older hosts cannot report setup; their prepare error remains authoritative.
              if (status && !status.installed) throw new Error(hostVoiceNotice(status, model));
              return mesh.prepareMessageSpeech(model);
            }).then(() => { entry.readyAt = Date.now(); })
              .catch(error => { if (hostVoiceWarmRef.current === entry) hostVoiceWarmRef.current = undefined; throw error; });
            hostVoiceWarmRef.current = warm = entry;
          }
          await warm.work;
        } else {
          await clientReferenceLoadRef.current;
          await ttsEngineRef.current.prepare(settings.model);
        }
      } catch (error) {
        setTtsState({ phase: "error", message: error instanceof Error ? error.message : "Voice preparation failed." });
        throw error;
      }
    },
    (message, signal) => {
      const client = meshChatRef.current;
      const settings = ttsSettingsRef.current;
      const inCall = voiceCall.getSnapshot().active;
      const model = inCall ? callModelRef.current : settings.hostModel;
      if (!client || (!inCall && settings.source !== "host")) return;
      if (inCall && model === "pocket" && settings.speed === 1) {
        const queue = new CallSpeechQueue();
        upcomingSpeech.current.set(message, queue);
        void client.streamCallSpeech(message.messageId, model, settings.speed, signal, message.speechRange, queue)
          .catch(error => queue.fail(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      const work = client.loadMessageSpeech(message.messageId, model, settings.speed, signal, message.speechRange);
      // The queue observes failure when this clause reaches the speaker.
      void work.catch(() => undefined);
      upcomingSpeech.current.set(message, work);
    },
  ));
  const ttsSettingsRef = useRef({
    source: ttsSource, hostModel: ttsHostModel,
    model: ttsModel,
    voice: ttsVoice,
    speed: ttsSpeed,
    autoRead: ttsAutoRead,
  });
  const workspace = meshView.workspace;
  const activeConversationId = workspace?.activeConversationId;
  const replicatedTranscript = useReplicatedTranscript(meshChat?.replicatedHistory, activeConversationId);
  const liveTranscript = replicatedTranscript && replicatedTranscript.conversationId === activeConversationId
    ? replicatedTranscript : null;
  // Cached turns paint first; host warm sync (or the replica) replaces them.
  const [cachedTranscript] = useState(() => authSession ? readCachedTranscript(authSession.principalId) : null);
  const warmTranscript = meshView.warmTranscript
    && (!activeConversationId || meshView.warmTranscript.conversationId === activeConversationId)
    ? meshView.warmTranscript
    : null;
  const shownTranscript = liveTranscript
    ?? warmTranscript
    ?? (cachedTranscript && (activeConversationId ?? cachedTranscript.conversationId) === cachedTranscript.conversationId
      ? cachedTranscript.transcript : null);
  const viewingDeviceId = meshChat?.replicatedHistory?.viewingDeviceId ?? cachedTranscript?.viewingDeviceId;
  useEffect(() => {
    const next = liveTranscript ?? warmTranscript;
    if (!authSession || !next || next.conversationId !== mainThreadId(DEFAULT_AGENT_ID)) return;
    writeCachedTranscript(authSession.principalId, {
      conversationId: next.conversationId,
      transcript: next,
      viewingDeviceId: meshChat?.replicatedHistory?.viewingDeviceId ?? null,
    });
  }, [authSession, liveTranscript, warmTranscript, meshChat]);
  const activeProjection = activeConversationId
    ? workspace?.projections[activeConversationId]
    : undefined;
  const avatarThread = mainThreadId(DEFAULT_AGENT_ID);
  const speechThread = callState.active ? avatarThread : activeConversationId;
  const speechProjection = speechThread ? workspace?.projections[speechThread] : undefined;
  const legacyActiveConversation = activeProjection?.conversation
    ?? workspace?.conversations.find((conversation) => conversation.conversationId === activeConversationId);
  const profileTemplates = useProfileTemplates(meshChat?.profileReplica);
  const showChatDiagnostics = useSyncExternalStore(subscribeChatDiagnostics, getChatDiagnosticsPreference);
  const modelConfigs = useModelConfigs(meshChat?.profileReplica);
  // The phone runs no model, so the enrolled host stands where desktop puts this computer.
  const chatDiagnostics = useMemo(() => {
    const hostId = meshView.enrolledHostDeviceId;
    const deviceName = (deviceId: string) => meshView.accountDevices?.find((device) => device.deviceId === deviceId)?.displayName
      ?? meshView.connectedDevices.find((device) => device.deviceId === deviceId)?.displayName;
    return resolveChatDiagnostics({
      profileId: activeConversationId ?? DEFAULT_AGENT_ID,
      profileTemplates,
      modelConfigs,
      localDeviceId: hostId,
      localDisplayName: hostId ? deviceName(hostId) : undefined,
      connectedDeviceIds: new Set(meshView.connectedDevices.map((device) => device.deviceId)),
      deviceName,
    });
  }, [activeConversationId, profileTemplates, modelConfigs, meshView.enrolledHostDeviceId, meshView.accountDevices, meshView.connectedDevices]);
  // An agent's main thread is open when the replica holds its template, whether or not the legacy list does.
  const agentThreadOpen = Boolean(activeConversationId && profileTemplates.has(activeConversationId));
  const [threadReturnId, setThreadReturnId] = useState<string | null>(null);
  const activeMetadata = replicatedTranscript && replicatedTranscript.conversationId === activeConversationId ? replicatedTranscript.metadata : undefined;
  const activeConversation = legacyActiveConversation && activeMetadata ? {
    ...legacyActiveConversation,
    title: activeMetadata.title ?? legacyActiveConversation.title,
    archivedAt: activeMetadata.archived === undefined ? legacyActiveConversation.archivedAt
      : activeMetadata.archived ? legacyActiveConversation.archivedAt ?? legacyActiveConversation.updatedAt : null,
  } : legacyActiveConversation;
  const activeConversationTitle = activeConversation
    ? deterministicConversationTitle(
        activeConversation,
        activeProjection?.messages.find((message) => message.role === "user")?.text,
      )
    : "Avatar";
  const activeOutbox = activeConversationId
    ? workspace?.outbox.filter((record) => record.conversationId === activeConversationId) ?? []
    : [];
  const activeRunBusy = activeProjection?.runs.some((run) =>
    run.state === "queued" || run.state === "running" || run.state === "cancelling"
  ) ?? false;
  const visibleScreenFrame = isAgentScreenFrameVisible(
    meshView.screenFrame,
    activeConversationId,
    activeProjection?.runs,
  )
    ? meshView.screenFrame : undefined;

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const stage = viewportRef.current?.querySelector<HTMLElement>(".mobile-main-stage");
      const chat = stage?.querySelector<HTMLElement>('section[aria-label="Avatar chat"]');
      const footer = chat?.lastElementChild;
      const composer = chat?.querySelector<HTMLElement>(".assistant-composer");
      const probe = document.createElement("div");
      probe.style.paddingTop = "env(safe-area-inset-top, 0px)";
      probe.style.paddingBottom = "env(safe-area-inset-bottom, 0px)";
      document.body.appendChild(probe);
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "chat-layout-measure",
        shellBottom: String(Math.round(viewportRef.current?.getBoundingClientRect().bottom ?? 0)),
        stageBottom: String(Math.round(stage?.getBoundingClientRect().bottom ?? 0)),
        chatBottom: String(Math.round(chat?.getBoundingClientRect().bottom ?? 0)),
        footerBottom: String(Math.round(footer?.getBoundingClientRect().bottom ?? 0)),
        composerBottom: String(Math.round(composer?.getBoundingClientRect().bottom ?? 0)),
        safeTop: getComputedStyle(probe).paddingTop,
        safeBottom: getComputedStyle(probe).paddingBottom,
      });
      probe.remove();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeConversationId]);

  useEffect(() => {
    if (!meshChat || !authSession) return;
    void meshChat.updateAuth(authSession.auth, authSession.principalId).catch((error) => {
      emitDeviceDebugEvent("openrtc-auth-refresh-failed", {
        errorCode: deviceDebugErrorCode(error),
      });
    });
  }, [meshChat, authSession]);
  const redirectedFrom = useRef<string | undefined>(undefined);
  useEffect(() => {
    const pinnedId = meshView.enrolledHostDeviceId;
    const pinned = state.devices.find((device) => device.id === pinnedId);
    const pinnedCannotRun = Boolean(pinned && pinned.status === "online" && pinned.routable && !pinned.hasLlm);
    if (!pinnedCannotRun) return;
    const next = state.devices.find((device) => device.hasLlm && device.id !== pinnedId);
    const key = `${pinnedId}->${next?.id ?? ""}`;
    if (!next || redirectedFrom.current === key) return;
    redirectedFrom.current = key;
    meshChatRef.current?.selectDevice(next.id);
  }, [state.devices, meshView.enrolledHostDeviceId]);
  // The phone's log already lists the Avatar thread, so open it without waiting for the host.
  const assistantSelectionPendingRef = useRef(false);
  useEffect(() => {
    const host = meshView.enrolledHostDeviceId;
    if (!meshChat || !workspace || !host || assistantSelectionRef.current === host || assistantSelectionPendingRef.current) return;
    assistantSelectionPendingRef.current = true;
    void meshChat.openAssistantConversation().then((opened) => {
      if (opened) assistantSelectionRef.current = host;
    }, () => {
      assistantSelectionRef.current = host;
      setWorkspaceActionError("Avatar history could not be opened. Reconnect to your computer before sending.");
    }).finally(() => { assistantSelectionPendingRef.current = false; });
  }, [meshChat, workspace, meshView.enrolledHostDeviceId]);
  const workspaceMessages = activeConversation?.conversationMode === "assistant" && activeProjection
    ? projectWorkspaceMessages(
        visibleConversationMessages(activeProjection.messages, activeProjection.runs),
        activeProjection.streaming,
      )
    : [];
  const composerValue = activeConversationId
    ? workspace?.drafts[activeConversationId] ?? ""
    : unsentDraft;
  const syncState = conversationSyncState(meshView.workspaceStatus, activeOutbox);
  const progress = useSteadyProgress(connectionProgress(meshView));
  const workspaceNotice = conversationWorkspaceNotice(
    workspace,
    meshView.workspaceStatus,
    workspaceActionError,
    activeOutbox,
  );
  const chatNotice = activeConversation?.archivedAt ? (
    <ConversationStateNotice
      className="mt-3"
      state="reset"
      title="This conversation is archived"
      description="Its history is read-only."
    />
  ) : profileModelMissing && activeConversationId !== avatarThread ? (
    // A specialist never falls back to Avatar's model, so say the config is empty and open its settings.
    <ConversationStateNotice
      className="mt-3"
      state="failure"
      title="This profile needs a model"
      description="Choose one in Models."
      action={<Button type="button" size="sm" variant="outline" onClick={() => setDeviceSettingsOpen(true)}>Open settings</Button>}
    />
  ) : workspaceNotice && workspaceNotice.state !== "queued" && workspaceNotice.state !== "syncing" ? (
    <ConversationStateNotice className="mt-3" {...workspaceNotice} />
  ) : null;

  useEffect(() => {
    let current = true;
    if (!meshChat || !activeConversationId) {
      setProfileModelMissing(false);
      return;
    }
    void meshChat.profileModelMissing(activeConversationId)
      .then(missing => { if (current) setProfileModelMissing(missing); })
      .catch(() => { if (current) setProfileModelMissing(false); });
    return () => { current = false; };
  }, [meshChat, activeConversationId, meshView]);

  useEffect(() => {
    let cancelled = false;
    emitE2eEvent("ui-mounted", { app: "mobile" });
    emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-shell-mounted" });
    if (!meshChat) {
      emitE2eEvent("mesh-unconfigured", { app: "mobile" });
      return undefined;
    }
    emitE2eEvent("mesh-starting", { app: "mobile", deviceId: meshChat.deviceId, scope: "user-device", runtime: meshChat.runtime });
    meshChatRef.current = meshChat;
    void meshChat.start().then(() => {
      if (!cancelled) {
        emitE2eEvent("mesh-started", { app: "mobile", deviceId: meshChat.deviceId });
      }
    }).catch((error) => {
      if (!cancelled) {
        emitE2eEvent("mesh-error", {
          app: "mobile",
          errorCode: deviceDebugErrorCode(error),
          diagnostic: isE2eEnabled()
            ? (error instanceof Error ? error.message : String(error)).slice(0, 1024)
            : undefined,
        });
      }
    });
    return () => {
      cancelled = true;
      meshChatRef.current = null;
      void meshChat.stop();
    };
  }, [meshChat]);

  useEffect(() => {
    if (!meshChat) return;
    emitE2eEvent("mesh-snapshot", { app: "mobile", localDeviceId: meshView.localDevice.deviceId, connectedDevices: meshView.connectedDevices.map((device) => device.deviceId), llmDevices: meshView.llmDevices.map((device) => device.deviceId), selectedDeviceId: meshView.selectedDeviceId ?? null });
    setState((current) => projectMobileUiFromMesh(current, meshView));
  }, [meshChat, meshView]);

  useEffect(() => {
    const cancelOnBackground = () => {
      if (document.visibilityState === "hidden") {
        if (!voiceCall.nativeAudio()) void voiceCall.stop();
        void speechEngineRef.current.cancel();
        void ttsEngineRef.current.stop();
        setSpeechPhase("idle");
      }
    };
    const refresh = () => {
      if (document.visibilityState === "visible" && voiceCall.nativeAudio()) void voiceCall.refresh();
    };
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("visibilitychange", cancelOnBackground);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("visibilitychange", cancelOnBackground);
      void speechEngineRef.current.cancel();
      void voiceCall.stop();
    };
  }, []);

  useEffect(() => {
    const engine = ttsEngineRef.current;
    const unsubscribe = engine.subscribe(setTtsState);
    return () => {
      unsubscribe();
      engine.destroy();
    };
  }, []);

  useEffect(() => {
    ttsSettingsRef.current = {
      source: ttsSource, hostModel: ttsHostModel,
      model: ttsModel,
      voice: ttsVoice,
      speed: ttsSpeed,
      autoRead: ttsAutoRead,
    };
    writeStoredText("assistant.tts.source", ttsSource);
    writeStoredText("assistant.tts.hostModel", ttsHostModel);
    writeStoredText("assistant.tts.model", ttsModel);
    writeStoredText("assistant.tts.clientModel", ttsModel);
    writeStoredText("assistant.tts.voice", ttsVoice);
    writeStoredText("assistant.tts.speed", String(ttsSpeed));
    writeStoredText("assistant.tts.autoRead", String(ttsAutoRead));
  }, [ttsModel, ttsVoice, ttsSpeed, ttsAutoRead, ttsSource, ttsHostModel]);

  async function toggleSpeech() {
    voiceError.clear();
    const engine = speechEngineRef.current;
    try {
      if (engine.recording) {
        setSpeechPhase("transcribing");
        const transcript = await engine.stopAndTranscribe();
        updateComposer(`${composerValue}${composerValue.trim() ? " " : ""}${transcript}`);
        showPartial();
        setSpeechPhase("idle");
        composerRef.current?.focus();
        return;
      }
      stopSpeaking();
      showPartial();
      setSpeechPhase("preparing");
      await engine.start();
      setSpeechPhase("recording");
    } catch (error) {
      voiceError.report(error instanceof Error ? error.message : String(error));
      await engine.cancel().catch(() => undefined);
      showPartial();
      setSpeechPhase("error");
    }
  }

  async function startCall() {
    if (!activeConversationId || !composerReady) return;
    voiceError.clear();
    if (!("__TAURI_INTERNALS__" in globalThis)) ttsEngineRef.current.activate();
    await speechEngineRef.current.cancel();
    showPartial();
    setSpeechPhase("idle");
    const mesh = meshChatRef.current;
    const model = mesh ? await callVoiceModel(voice => mesh.ensureHostVoice(voice, false), ttsHostModel) : ttsHostModel;
    callModelRef.current = model;
    callContextRef.current = [authSession?.principalId, meshView.enrolledHostDeviceId, avatarThread].join(":");
    await voiceCall.start(avatarThread, model);
  }

  function updateComposer(value: string): void {
    if (activeConversationId) {
      try {
        meshChatRef.current?.setConversationDraft(activeConversationId, value);
        setWorkspaceActionError("");
      } catch (error) {
        setWorkspaceActionError(mobileWorkspaceActionFailure("save_draft", error));
      }
    } else {
      setUnsentDraft(value);
    }
  }

  /** Opens a messaged teammate's own chat; Back returns to the conversation that named it. */
  function openAgentThread(conversationId: string): void {
    setThreadReturnId(activeConversationId ?? null);
    void selectConversation(conversationId);
  }

  /** The voice call shown over the conversation it was made in. */
  const [openCall, setOpenCall] = useState<{ conversationId: string | undefined; callId: string; title: string } | null>(null);

  function closeAgentThread(): void {
    const target = threadReturnId;
    setThreadReturnId(null);
    if (target) void selectConversation(target);
  }

  async function selectConversation(conversationId: string): Promise<void> {
    const current = meshChatRef.current;
    if (!current) return;
    setWorkspaceActionError("");
    try {
      await current.selectConversation(conversationId);
      requestAnimationFrame(() => composerRef.current?.focus());
    } catch (error) {
      setWorkspaceActionError(mobileWorkspaceActionFailure("load", error));
    }
  }

  function sendMessageText(value: string): void {
    if (ttsSettingsRef.current.autoRead) ttsEngineRef.current.activate();
    const text = value.trim();
    const current = meshChatRef.current;
    if (!text) return;
    if (!agentThreadOpen && (!workspace || activeConversation?.conversationMode !== "assistant")) {
      setWorkspaceActionError("Connect to an Avatar host before sending. Your draft is still here.");
      return;
    }
    if (!current) {
      setWorkspaceActionError("Device sync is unavailable.");
      return;
    }
    composerRef.current?.focus();
    setPendingPromptCount((count) => count + 1);
    setWorkspaceActionError("");
    // The composer's default target is Avatar's main thread, never a specialist's by accident.
    void current.sendConversationPrompt(text, activeConversationId ?? avatarThread).catch((error) => {
      setWorkspaceActionError(mobileWorkspaceActionFailure("send", error));
    }).finally(() => setPendingPromptCount((count) => Math.max(0, count - 1)));
  }

  // An overtaken prompt is asked again as a new turn after the whole history.
  function askAgain(message: ReplicatedMessageLike): void {
    const current = meshChatRef.current;
    if (!current || !activeConversationId) {
      setWorkspaceActionError("Device sync is unavailable.");
      return;
    }
    setPendingPromptCount((count) => count + 1);
    setWorkspaceActionError("");
    void current.sendConversationPrompt(message.text, activeConversationId).catch((error) => {
      setWorkspaceActionError(mobileWorkspaceActionFailure("send", error));
    }).finally(() => setPendingPromptCount((count) => Math.max(0, count - 1)));
  }

  function sendMessage(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    sendMessageText(composerValue);
  }

  function composerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  async function deleteMessages(conversationId: string, messageIds: string[]): Promise<void> {
    try {
      setWorkspaceActionError("");
      await meshChatRef.current?.deleteConversationMessages(conversationId, messageIds);
    } catch {
      setWorkspaceActionError("The message was not deleted. Try again.");
    }
  }

  async function retryConversationMessage(messageId: string): Promise<void> {
    const current = meshChatRef.current;
    if (!current || !activeConversationId) {
      const message = "The failed response is unavailable.";
      setWorkspaceActionError(message);
      throw new Error(message);
    }
    setPendingPromptCount((count) => count + 1);
    try {
      setWorkspaceActionError("");
      await current.retryConversationResponse(messageId, activeConversationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWorkspaceActionError(message);
      throw error;
    } finally {
      setPendingPromptCount((count) => Math.max(0, count - 1));
    }
  }

  useEffect(() => {
    const engine = ttsEngineRef.current;
    engine.onSpeech = cue => { if (!("envelope" in cue)) voiceCall.reportLevel("level" in cue ? Math.sqrt(cue.level) : 0, "output"); };
    return () => { engine.onSpeech = undefined; };
  }, [voiceCall]);

  useEffect(() => {
    stopSpeaking();
  }, [speechThread, meshView.enrolledHostDeviceId, authSession?.principalId, ttsSource, ttsModel, ttsHostModel, ttsAutoRead]);
  useEffect(() => {
    const hide = () => { if (document.visibilityState === "hidden") stopSpeaking(); };
    document.addEventListener("visibilitychange", hide);
    return () => { document.removeEventListener("visibilitychange", hide); responseSpeechRef.current.stop(); };
  }, []);

  useEffect(() => {
    const context = [authSession?.principalId, meshView.enrolledHostDeviceId, speechThread].join(":");
    if (voiceCall.getSnapshot().active && callContextRef.current !== context) void voiceCall.stop();
    if (speechContextRef.current !== context) {
      responseSpeechRef.current.stop();
      speechContextRef.current = context;
      // Seed restored history without replaying it after authentication or navigation.
      responseSpeechRef.current.observe(speechProjection?.messages ?? [], false);
      return;
    }
    responseSpeechRef.current.observe(speechProjection?.messages ?? [],
      !voiceCall.nativeAudio() && (ttsAutoRead || callState.active && Boolean(callState.startedAt))
        && (!callState.active || "__TAURI_INTERNALS__" in globalThis || callState.speaker !== false)
        && (!callState.active || callState.audioEnabled !== false)
        && meshView.workspaceStatus === "current" && document.visibilityState !== "hidden",
      speechProjection?.streaming ?? []);
  }, [speechProjection, meshView.workspaceStatus, speechThread, meshView.enrolledHostDeviceId, authSession?.principalId, ttsAutoRead, callState.active, callState.startedAt, callState.speaker, callState.audioEnabled]);

  async function speakMessage(messageId: string, text: string, automatic?: SpeechSentence): Promise<void> {
    if (!automatic) responseSpeechRef.current.stop();
    const request = ++speechRequestRef.current;
    setSpeakingMessageId(messageId);
    setSpeechPhase(phase => phase === "error" ? "idle" : phase);
    const settings = ttsSettingsRef.current;
    const voice = voiceCall.getSnapshot().active ? callModelRef.current : settings.source === "host" ? settings.hostModel : settings.model;
    const trace = (stage: string) => emitDeviceDebugEvent("conversation-trace", {
      traceKind: "message-speech-" + stage, messageId, eventKind: voice, streamSequence: String(request),
    });
    trace("playback-requested");
    let loaded = false;
    const unsubscribe = ttsEngineRef.current.subscribe(state => {
      if (!loaded || state.phase !== "playing" || speechRequestRef.current !== request) return;
      trace("playback-starting");
      if (automatic) responseSpeechRef.current.playbackStarted(automatic);
      // Generation and decoding can stall. Keep listening until playback starts.
      if (voiceCall.getSnapshot().active && playingCallRequest.current !== request) {
        playingCallRequest.current = request;
        playingCallClause.current = automatic;
        void voiceCall.setPlaying(true, { text });
      }
    });
    try {
      if (ttsSettingsRef.current.source === "host" || voiceCall.getSnapshot().active) {
        const client = meshChatRef.current;
        const { hostModel, speed } = ttsSettingsRef.current;
        const inCall = voiceCall.getSnapshot().active;
        const model = inCall ? callModelRef.current : hostModel;
        const pending = automatic && upcomingSpeech.current.get(automatic);
        if (inCall && model === "pocket" && speed === 1) {
          if (!client) throw new Error("Connect to your computer to play speech.");
          trace("host-requested");
          await ttsEngineRef.current.playStreamed(async (signal, player) => {
            loaded = true;
            if (pending instanceof CallSpeechQueue) await pending.drain(player, signal);
            else await client.streamCallSpeech(messageId, model, speed, signal, automatic?.speechRange, {
              append: pcm => player.append(pcm),
              wav: bytes => player.wav(bytes),
              complete: () => player.finish(),
            });
            if (!signal.aborted) {
              loaded = true;
              trace("host-received");
            }
          });
        } else {
        // Web Audio activation happens synchronously inside playReceived before requesting the host.
        await ttsEngineRef.current.playReceived(async signal => {
          if (!client) throw new Error("Connect to your computer to play speech.");
          trace("host-requested");
          const bytes = await (pending instanceof CallSpeechQueue ? undefined : pending) ?? client.loadMessageSpeech(messageId,
            model, speed, signal, automatic?.speechRange);
          if (!signal.aborted) {
            loaded = true;
            trace("host-received");
          }
          return bytes;
        }, automatic ? automatic.text.length : text.length);
        }
      } else {
        await clientReferenceLoadRef.current;
        if (speechRequestRef.current !== request) return;
        loaded = true;
        await ttsEngineRef.current.play(text, settings.voice, settings.speed, settings.model);
      }
      trace("playback-completed");
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        emitDeviceDebugEvent("conversation-trace", {
          traceKind: "message-speech-playback-failed", messageId, eventKind: voice,
          errorCode: deviceDebugErrorCode(error),
        });
        setSpeechPhase("error");
      }
      if (automatic) throw error;
    } finally {
      unsubscribe();
      if (playingCallRequest.current === request) {
        playingCallRequest.current = playingCallClause.current = undefined;
        await voiceCall.setPlaying(false);
      }
      if (speechRequestRef.current === request) setSpeakingMessageId(undefined);
    }
  }

  function stopSpeaking(): void {
    responseSpeechRef.current.stop();
    speechRequestRef.current += 1;
    if (playingCallRequest.current !== undefined) {
      playingCallRequest.current = undefined;
      void voiceCall.setPlaying(false);
    }
    playingCallClause.current = undefined;
    setSpeakingMessageId(undefined);
    void ttsEngineRef.current.stop();
    ttsEngineRef.current.setFloor("play");
  }

  const composerReady = Boolean(meshChat && (agentThreadOpen || (workspace && activeConversation?.conversationMode === "assistant"))) && !activeConversation?.archivedAt;
  const composerEditable = !activeConversation?.archivedAt;
  const enrolledHostDevice = meshView.enrolledHostDeviceId
    ? state.devices.find((device) => device.id === meshView.enrolledHostDeviceId)
    : undefined;
  const enrolledHostOnline = Boolean(
    meshView.enrolledHostDeviceId
    && enrolledHostDevice?.status === "online"
    && enrolledHostDevice.hasLlm
    && enrolledHostDevice.routable,
  );
  const hostReady = meshView.enrollmentStatus === "enrolled" && enrolledHostOnline && composerReady;
  const onboarding = useControllerOnboarding({
    hostReady: meshView.enrollmentStatus === "enrolled" && enrolledHostOnline,
    disabled: isE2eEnabled() || Boolean(runtimeE2eConfig) || import.meta.env.MODE === "test",
  });
  const hasChatMessages = workspaceMessages.length > 0 || (shownTranscript?.items.length ?? 0) > 0;
  const welcomeConversation = !onboarding.active
    && hostReady
    && Boolean(activeConversation?.conversationMode === "assistant" || agentThreadOpen)
    && !hasChatMessages;
  useEffect(() => {
    if (hasChatMessages) emitDeviceDebugEvent("conversation-trace", { traceKind: "mobile-history-shown" });
  }, [hasChatMessages]);
  // Keep cached history visible while the host is offline; only use empty while waiting for a host.
  const chatStageMode = welcomeConversation
    ? "welcome" as const
    : hasChatMessages
      ? "history" as const
      : "empty" as const;
  const controllerSurface = useMemo(
    () => createMobileControllerSurface(meshChat, {
      chatReady: composerReady,
      hasMessages: hasChatMessages,
    }),
    [meshChat, composerReady, hasChatMessages],
  );
  const controllerSnapshot = controllerSurface.getSnapshot();
  const activeApprovalMessages = useMemo(() => {
    if (shownTranscript) {
      return transcriptMessages(
        withLiveReplies(shownTranscript.items, activeProjection?.streaming ?? []),
      );
    }
    return workspaceMessages;
  }, [shownTranscript, activeProjection?.streaming, workspaceMessages]);
  const pendingApprovalPrompt = useMemo(
    () => findLatestPendingApprovalPrompt(activeApprovalMessages),
    [activeApprovalMessages],
  );
  const visibleApprovalPrompt = pendingApprovalPrompt
    && !activeConversation?.archivedAt
    && !dismissedApprovalPromptIds.has(pendingApprovalPrompt.messageId)
    ? pendingApprovalPrompt
    : null;
  const dismissApprovalPrompt = (messageId: string) => {
    setDismissedApprovalPromptIds((current) => {
      if (current.has(messageId)) return current;
      const next = new Set(current);
      next.add(messageId);
      return next;
    });
  };
  const respondToApprovalPrompt = (messageId: string, responseText: string) => {
    dismissApprovalPrompt(messageId);
    if (composerReady && meshChatRef.current) {
      sendMessageText(responseText);
    } else {
      updateComposer(responseText);
    }
  };
  const liveChatApprovals = <MobileApprovalCenter
    approvals={meshView.approvals ?? []}
    onDecision={(id, decision) => meshChatRef.current?.decideApproval(id, decision) ?? Promise.reject(new Error("OpenRTC is not configured."))}
  />;
  const chatApprovals = <>
    {liveChatApprovals}
    {visibleApprovalPrompt ? (
      <DockedApprovalPrompt
        key={visibleApprovalPrompt.messageId}
        prompt={visibleApprovalPrompt.prompt}
        touchFriendly
        onRespond={(text) => respondToApprovalPrompt(visibleApprovalPrompt.messageId, text)}
        onDismiss={() => dismissApprovalPrompt(visibleApprovalPrompt.messageId)}
      />
    ) : null}
  </>;
  /** What the conversation and a voice call opened from it both show. */
  const conversation: Parameters<typeof MobileConversation>[0] = {
    onOpenAgentThread: openAgentThread,
    messages: workspaceMessages,
    showThinking: profileTemplates.get(activeConversation?.task?.profileId ?? activeConversationId ?? "")?.showThinking ?? false,
    showDiagnostics: showChatDiagnostics,
    projections: workspace?.projections,
    transcript: shownTranscript
      ? { items: withLiveReplies(shownTranscript.items, activeProjection?.streaming ?? []), viewingDeviceId } : undefined,
    screenFrame: visibleScreenFrame,
    loadToolResultImage: meshChat?.loadToolResultImage,
    onOpenReport: meshChat?.openReport,
    busy: activeRunBusy,
    hasActiveConversation: activeConversation?.conversationMode === "assistant" || agentThreadOpen || Boolean(shownTranscript),
    speakingMessageId,
    speechPreparing: ttsState.phase === "generating" || ttsState.phase === "loading" || ttsState.phase === "downloading",
    onSpeak: (messageId, text) => void speakMessage(messageId, text),
    onStopSpeaking: stopSpeaking,
    onRetry: activeRunBusy
      ? undefined
      : retryConversationMessage,
    onAskAgain: activeRunBusy || activeConversation?.archivedAt
      ? undefined
      : askAgain,
    onRecommendationDraft: activeConversationId && !activeConversation?.archivedAt
      ? (suggestedDraft) => {
        const current = meshChatRef.current;
        if (!current) throw new Error("Conversation sync is not ready.");
        const existingDraft = current.view().workspace?.drafts[activeConversationId]?.trimEnd() ?? "";
        current.setConversationDraft(
          activeConversationId,
          [existingDraft, suggestedDraft].filter(Boolean).join("\n\n"),
        );
      } : undefined,
    // A run may still be writing to the thread.
    onDeleteMessages: activeRunBusy || !shownTranscript || !activeConversationId ? undefined : (messageIds) => deleteMessages(activeConversationId, messageIds),
  };
  const recording = speechPhase === "recording";
  const chatComposer = <LivePromptBar
    value={composerValue}
    inputRef={composerRef}
    formAriaLabel="Message composer"
    disabled={!composerEditable}
    placeholder={`Message ${profileTemplates.get(activeConversationId?.split(":task:")[0] ?? "")?.displayName || "Avatar"}`}
    canSend={composerReady}
    partial={partial}
    notice={voiceError.notice}
    onChange={updateComposer}
    onKeyDown={composerKeyDown}
    onSubmit={sendMessage}
    mic={nativeSpeechAvailable ? {
      label: recording ? "Stop local speech recording" : "Start local speech recording",
      active: recording,
      disabled: callState.active || !composerEditable || speechPhase === "preparing" || speechPhase === "transcribing",
      onPress: () => void toggleSpeech(),
    } : undefined}
    // The call overlay owns hang-up while a call is up, so this button only ever starts one.
    call={{ label: "Start call", active: false, disabled: !composerReady || callState.active || recording, onPress: () => void startCall() }}
  />;

  return (
    <div
      ref={viewportRef}
      className="assistant-focused mobile-app-viewport flex min-h-0 flex-col bg-page text-ink"
      data-testid="mobile-app-viewport"
      data-controller-ready={controllerSnapshot.chatReady ? "true" : "false"}
      data-controller-enrollment={controllerSnapshot.enrollmentStatus}
    >
      <ConversationHeader className="mobile-beautiful-header" title={activeConversation ? activeConversationTitle : "Avatar"}
        // The chat itself says so while the phone is still reconnecting.
        syncState={progress ? undefined : syncState}
        leading={threadReturnId && threadReturnId !== activeConversationId
          ? <Button variant="ghost" size="icon" aria-label="Back to conversation" onClick={closeAgentThread}><ChevronLeft className="size-5" aria-hidden="true" /></Button>
          : undefined}
        actions={<Button variant="ghost" size="icon" aria-label="Avatar preferences" onClick={() => setDeviceSettingsOpen(true)}><Settings2 className="size-5" aria-hidden="true" /></Button>} />
      {callState.active ? <div className="assistant-call-dock"><AssistantCallPanel touchFriendly state={{ ...callState, error: undefined }} level={voiceCall.subscribeLevel}
        audioLabel={"__TAURI_INTERNALS__" in globalThis ? "Speaker" : "Audio"}
        onHangUp={() => void voiceCall.stop()} onMute={() => void voiceCall.setMuted(!callState.muted)}
        onSpeaker={() => { if (!("__TAURI_INTERNALS__" in globalThis)) stopSpeaking(); void voiceCall.setSpeaker(callState.speaker === false); }} /></div> : null}
      <ClientSettings
        open={deviceSettingsOpen}
        onOpenChange={setDeviceSettingsOpen}
        accountControl={accountControl}
        state={state}
        enrolledHostDeviceId={meshView.enrolledHostDeviceId}
        enrollmentStatus={meshView.enrollmentStatus}
        connectionMessage={meshView.connectionMessage}
        hostModelCatalog={meshView.hostModelCatalog}
        harnessFleet={meshView.harnessFleet}
        localDeviceId={meshView.localDevice?.deviceId}
        accountDevices={meshView.accountDevices}
        forgottenDevices={forgottenDevices}
        onRemoveOfflineDevice={meshChat ? removeOfflineDevice : undefined}
        meshChat={meshChat}
        harnesses={meshView.harnessFleet.harnesses}
        onSelect={(id) => meshChatRef.current?.selectDevice(id)}
        tts={{
          source: ttsSource, hostModel: ttsHostModel,
          model: ttsModel,
          voice: ttsVoice,
          speed: ttsSpeed,
          autoRead: ttsAutoRead,
          state: ttsState,
        }}
        onTtsSourceChange={setTtsSource}
        onTtsHostModelChange={setTtsHostModel}
        onTtsModelChange={setTtsModel}
        onTtsVoiceChange={setTtsVoice}
        onTtsSpeedChange={setTtsSpeed}
        onTtsAutoReadChange={setTtsAutoRead}
        clientReferenceName={clientReferenceName}
        onClientReferenceChange={changeClientReference}
        onPrepareClientVoice={prepareClientVoice}
        onPreviewClientVoice={previewClientVoice}
        onStopClientVoice={() => void ttsEngineRef.current.stop()}
      />
      <MobileMemorySheet
        open={memoryOpen}
        onOpenChange={setMemoryOpen}
        conversationId={activeConversation?.conversationMode === "assistant"
          ? activeConversation.conversationId
          : undefined}
        meshChat={meshChat}
      />
      <div className="mobile-main-stage mobile-main-stage-chat flex min-h-0 flex-1 flex-col">
      {showChatDiagnostics && !onboarding.active && !welcomeConversation ? (
        <div className="mobile-chat-diagnostics"><ChatDiagnosticsBar {...chatDiagnostics} /></div>
      ) : null}
        <IceCreamHarness
          welcome={welcomeConversation || onboarding.active}
          approval={onboarding.active ? null : chatApprovals}
          composer={onboarding.active ? null : chatComposer}
        >
          {onboarding.active && onboarding.step ? (
            <ControllerOnboarding
              step={onboarding.step}
              index={onboarding.index}
              total={onboarding.total}
              canContinue={onboarding.canContinue}
              firstName={authSession?.account.displayName?.trim().split(/\s+/u)[0]}
              hostName={enrolledHostDevice?.name}
              hostStatus={meshView.enrolledHostDeviceId
                ? (enrolledHostOnline ? "Connected" : "Turn on your computer to continue")
                : (meshView.enrollmentStatus === "enrolling" ? "Looking for your computer…" : "Not found yet")}
              connectionMessage={meshView.connectionMessage}
              autoRead={ttsAutoRead}
              onAutoReadChange={setTtsAutoRead}
              onOpenSettings={() => setDeviceSettingsOpen(true)}
              onCompleteStep={onboarding.completeStep}
              onSkipStep={onboarding.skipStep}
              onFinished={onboarding.completeAll}
            />
          ) : (
            <AssistantChatStage
              mode={chatStageMode}
              firstName={authSession?.account.displayName?.trim().split(/\s+/u)[0]}
              composer={chatComposer}
              approval={chatApprovals}
              ready={composerReady}
              onSuggestion={(text) => sendMessageText(text)}
              notice={chatStageMode === "history" ? undefined : chatNotice}
              empty={progress ? <div className="grid min-h-0 flex-1 place-items-center"><ConnectionProgress label={progress} /></div> : (
                <ConversationEmptyState
                  title="Your Avatar"
                  description="Send a message to start your conversation."
                />
              )}
            >
              <MobileFileActions files={meshChat?.files} computers={(meshView.conversationHosts ?? []).map(computer => computer.deviceId).join("\n")}>
              <MobileConversation {...conversation} notice={chatNotice} progress={progress}
                onOpenVoiceCall={(callId, title) => setOpenCall({ conversationId: activeConversationId, callId, title })} />
              {openCall && openCall.conversationId === activeConversationId ? (
                <MobileVoiceCall title={openCall.title} onBack={() => setOpenCall(null)}>
                  <MobileConversation key={openCall.callId} {...conversation} callId={openCall.callId} />
                </MobileVoiceCall>
              ) : null}
              </MobileFileActions>
            </AssistantChatStage>
          )}
        </IceCreamHarness>
      </div>
    </div>
  );
}

export function EditHermesTaskSheet({
  job,
  open,
  onOpenChange,
  onUpdate,
}: {
  job?: HermesJob;
  open: boolean;
  onOpenChange(open: boolean): void;
  onUpdate(job: HermesJob, patch: { name: string; prompt?: string; schedule: string; timezone?: string }): Promise<void>;
}) {
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [schedule, setSchedule] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!job) return;
    setName(job.name);
    setPrompt(job.prompt);
    setSchedule(job.schedule.expression);
    setError("");
  }, [job?.jobId]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!job) return;
    setSaving(true);
    setError("");
    try {
      await onUpdate(job, {
        name: name.trim(),
        ...(hermesJobHasNonPromptSource(job) ? {} : { prompt: prompt.trim() }),
        schedule: schedule.trim(),
        timezone: job.schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      onOpenChange(false);
    } catch (nextError) {
      setError(nextError instanceof Error
        ? `${nextError.message} Your edit is still here; review it and retry against the latest task.`
        : "The task changed on another device. Your edit is still here for review.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <Sheet.Root open={open} onOpenChange={onOpenChange}>
      <Sheet.Portal>
        <Sheet.Backdrop className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" />
        <Sheet.Viewport className="mobile-bottom-sheet-viewport fixed inset-0 z-50 flex items-end">
          <Sheet.Popup className="mobile-bottom-sheet max-h-[88dvh] w-full overflow-y-auto rounded-t-[var(--radius-window)] bg-surface p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-[var(--shadow-floating)]">
            <header className="mb-4 flex items-center justify-between">
              <div>
                <Sheet.Title className="font-semibold">Edit task</Sheet.Title>
              </div>
              <Sheet.Close render={<Button variant="ghost" size="icon" aria-label="Close" />}><X className="size-4" /></Sheet.Close>
            </header>
            <form className="grid gap-4" onSubmit={submit}>
              <label className="grid gap-1 text-sm">Name<Input value={name} onChange={(event) => setName(event.target.value)} required maxLength={512} /></label>
              {job && hermesJobHasNonPromptSource(job) ? (
                <p className="text-sm text-muted-foreground">This task uses {job.skills?.length ? `skills (${job.skills.join(", ")})` : "a script"} on your computer. Editing here won’t change that.</p>
              ) : (
                <label className="grid gap-1 text-sm">What should Avatar do?<Textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} required rows={4} /></label>
              )}
              <label className="grid gap-1 text-sm">Schedule<Input value={schedule} onChange={(event) => setSchedule(event.target.value)} required /></label>
              {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
              <Button type="submit" disabled={saving || !name.trim() || (!job || !hermesJobHasNonPromptSource(job)) && !prompt.trim() || !schedule.trim()}>{saving ? "Saving…" : "Save changes"}</Button>
            </form>
          </Sheet.Popup>
        </Sheet.Viewport>
      </Sheet.Portal>
    </Sheet.Root>
  );
}

function DeleteHermesTaskSheet({
  job,
  open,
  onOpenChange,
  onDelete,
}: {
  job?: HermesJob;
  open: boolean;
  onOpenChange(open: boolean): void;
  onDelete(job: HermesJob): Promise<void>;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    if (!job) return;
    setDeleting(true);
    setError("");
    try {
      await onDelete(job);
      onOpenChange(false);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setDeleting(false);
    }
  }
  return (
    <Sheet.Root open={open} onOpenChange={onOpenChange}>
      <Sheet.Portal>
        <Sheet.Backdrop className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" />
        <Sheet.Viewport className="mobile-bottom-sheet-viewport fixed inset-0 z-50 flex items-end">
          <Sheet.Popup className="mobile-bottom-sheet w-full rounded-t-[var(--radius-window)] bg-surface p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-[var(--shadow-floating)]">
            <Sheet.Title className="font-semibold">Delete task?</Sheet.Title>
            <Sheet.Description className="mt-1 text-sm text-muted-foreground">{job?.name ?? "This task"} won’t run again. You can’t undo this.</Sheet.Description>
            {error ? <p className="mt-3 text-sm text-destructive" role="alert">{error}</p> : null}
            <div className="mt-5 grid grid-cols-2 gap-2">
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="button" variant="destructive" disabled={deleting} onClick={() => void remove()}>{deleting ? "Deleting…" : "Delete"}</Button>
            </div>
          </Sheet.Popup>
        </Sheet.Viewport>
      </Sheet.Portal>
    </Sheet.Root>
  );
}

function testOnlyAuthSession(): AssistantOpenRtcSession | undefined {
  return import.meta.env.MODE === "test" ? TEST_ONLY_AUTH_SESSION : undefined;
}

function CreateHermesTaskSheet({
  open,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onCreate(input: { name: string; prompt: string; schedule: string; timezone?: string }): Promise<void>;
}) {
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [schedule, setSchedule] = useState("0 8 * * *");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onCreate({
        name: name.trim(),
        prompt: prompt.trim(),
        schedule: schedule.trim(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      setName("");
      setPrompt("");
      onOpenChange(false);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Sheet.Root open={open} onOpenChange={onOpenChange}>
      <Sheet.Portal>
        <Sheet.Backdrop className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" />
        <Sheet.Viewport className="mobile-bottom-sheet-viewport fixed inset-0 z-50 flex items-end">
          <Sheet.Popup className="mobile-bottom-sheet max-h-[88dvh] w-full overflow-y-auto rounded-t-[var(--radius-window)] bg-surface p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-[var(--shadow-floating)]">
            <header className="mb-4 flex items-center justify-between">
              <div>
                <Sheet.Title className="font-semibold">New task</Sheet.Title>
              </div>
              <Sheet.Close render={<Button variant="ghost" size="icon" aria-label="Close" />}><X className="size-4" /></Sheet.Close>
            </header>
            <form className="grid gap-4" onSubmit={submit}>
              <label className="grid gap-1 text-sm">Name<Input value={name} onChange={(event) => setName(event.target.value)} required maxLength={512} /></label>
              <label className="grid gap-1 text-sm">What should Avatar do?<Textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} required rows={4} /></label>
              <label className="grid gap-1 text-sm">Schedule<Input value={schedule} onChange={(event) => setSchedule(event.target.value)} required placeholder="0 8 * * *" /></label>
              {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
              <Button type="submit" disabled={saving || !name.trim() || !prompt.trim() || !schedule.trim()}>{saving ? "Creating…" : "Create task"}</Button>
            </form>
          </Sheet.Popup>
        </Sheet.Viewport>
      </Sheet.Portal>
    </Sheet.Root>
  );
}

interface MobileApproval {
  permissionRequestId: string;
  title: string;
  description: string;
  command?: string | null;
  allowSession?: boolean;
  allowAlways?: boolean;
}

/** Every request that waits: each one expires by itself, so none may hide behind another. */
export function MobileApprovalCenter({ approvals, onDecision }: {
  approvals: MobileApproval[];
  onDecision(id: string, decision: ApprovalChoice | "cancel"): Promise<void>;
}) {
  if (approvals.length === 0) return null;
  return <div className="mx-auto mb-2 grid max-h-[60dvh] w-full max-w-[720px] gap-2 overflow-y-auto">
    {approvals.map((approval) => <MobileApprovalRequest key={approval.permissionRequestId} approval={approval} onDecision={onDecision} />)}
  </div>;
}

function MobileApprovalRequest({ approval, onDecision }: {
  approval: MobileApproval;
  onDecision(id: string, decision: ApprovalChoice): Promise<void>;
}) {
  const [error, setError] = useState("");
  async function decide(decision: ApprovalChoice) {
    setError("");
    try {
      await onDecision(approval.permissionRequestId, decision);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    }
  }
  return (
    <section aria-label="Approval request">
      <ApprovalCard liveApproval={{
        title: approval.title,
        detail: approval.description,
        command: approval.command,
        touchFriendly: true,
        onAllowSession: approval.allowSession ? () => void decide("allow_session") : undefined,
        onAllowAlways: approval.allowAlways ? () => void decide("allow_always") : undefined,
        onAllow: () => void decide("allow_once"),
        onDeny: () => void decide("deny_once"),
      }} />
      {error ? <p className="px-2 pb-1 text-xs text-red" role="alert">{error}</p> : null}
    </section>
  );
}

/** One voice call's messages over the conversation, which keeps its place underneath. */
export function MobileVoiceCall({ title, onBack, children }: { title: string; onBack(): void; children: ReactNode }) {
  return <section aria-label={title} className="mobile-voice-call">
    <header>
      <Button variant="ghost" size="icon" aria-label="Back to conversation" onClick={onBack}><ChevronLeft className="size-5" aria-hidden="true" /></Button>
      <h2>{title}</h2>
    </header>
    {children}
  </section>;
}

export type MobileConversationMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  parts?: readonly ConversationPart[];
  status?: "pending" | "streaming" | "final" | "cancelled" | "error";
  route?: string | null;
  executorDeviceName?: string | null;
  metrics?: BeautifulMessageMetrics | null;
  failure?: MessageFailure;
};

export function MobileConversation({
  onOpenReport,
  loadToolResultImage,
  messages: allMessages,
  projections,
  screenFrame,
  notice,
  progress,
  busy,
  hasActiveConversation,
  showThinking,
  showDiagnostics = false,
  speakingMessageId,
  speechPreparing,
  onSpeak,
  onStopSpeaking,
  onRetry,
  onRecommendationDraft,
  transcript: allTranscript,
  onAskAgain,
  onOpenAgentThread,
  onDeleteMessages,
  callId,
  onOpenVoiceCall,
}: {
  /** Remove recorded messages from the conversation on every device. */
  onDeleteMessages?(messageIds: string[]): void | Promise<void>;
  /** Show only what was said in this voice call. Without it each call is one marker. */
  callId?: string;
  onOpenVoiceCall?(callId: string, title: string): void;
  /** Opens the chat of a teammate the agent messaged. */
  onOpenAgentThread?(conversationId: string): void;
  /** The replicated threads, read for the status of workers the agent messaged. */
  projections?: ConversationWorkspaceClientSnapshot["projections"];
  onOpenReport?: (report: import("@assistant/core/conversation").MarkdownReport) => Promise<void>;
  loadToolResultImage?: ToolResultImageLoader;
  messages: MobileConversationMessage[];
  screenFrame?: AgentScreenFrame;
  notice?: ReactNode;
  /** What the phone is doing to get up to date, shown after the last message. */
  progress?: string;
  busy: boolean;
  hasActiveConversation: boolean;
  showThinking?: boolean;
  showDiagnostics?: boolean;
  speakingMessageId?: string;
  speechPreparing?: boolean;
  onSpeak(messageId: string, text: string): void;
  onStopSpeaking(): void;
  onRetry?(messageId: string): void | Promise<void>;
  onRecommendationDraft?(draft: string): void | Promise<void>;
  /** Replicated projection. When set, its items render in place of `messages`, with divergence notices. */
  transcript?: { items: readonly TranscriptItem<ReplicatedMessageLike>[]; viewingDeviceId?: string | null };
  onAskAgain?(message: ReplicatedMessageLike): void;
}) {
  // Bookkeeping rows stay in history, but the conversation shows only what the agent says.
  const messages = allMessages.filter((message) => {
    const call = voiceCallOf(message.id);
    return !isBookkeepingRow(message) && (callId ? call?.callId === callId && !call.end : !call || call.end);
  });
  const { regenerated, regenerateFor } = useRegenerate(messages.at(-1)?.id, onRetry);
  const transcript = useMemo(() => {
    if (!allTranscript) return undefined;
    const rows = withoutBookkeepingRows(allTranscript.items);
    return { ...allTranscript, items: withFailuresOnPrompts(callId ? voiceCallItems(rows, callId) : withVoiceCalls(rows), regenerated) };
  }, [allTranscript?.items, allTranscript?.viewingDeviceId, regenerated, callId]);
  const agentDirectory = useCallback((delivery: AgentDelivery) => messagedAgent(projections, delivery, onOpenAgentThread),
    [projections, onOpenAgentThread]);
  const divergenceSelection = useDivergenceSelection(transcript?.viewingDeviceId);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualContainerRef = useRef<HTMLDivElement>(null);
  const virtualRef = useRef<VirtuosoHandle>(null);
  const pinnedRef = useRef(true);
  // Shown while the reader is away from the latest message; following resumes only at the end.
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  const reducedMotion = usePrefersReducedMotion();
  const lastMessage = messages.at(-1);
  // Transcript mode counts every replicated message, across branches, so the
  // threshold does not depend on which branch is selected.
  const messageCount = transcript ? transcriptMessageCount(transcript.items) : messages.length;
  const virtualized = messageCount > MOBILE_VIRTUALIZATION_THRESHOLD;
  // A long history opens on its newest rows, drawn plainly. The virtual list measures itself behind
  // them and takes their place once its own newest row rests at the same spot, so nothing blinks.
  const [fullList, setFullList] = useState<"off" | "measuring" | "shown">("off");
  if (!virtualized && fullList !== "off") setFullList("off");
  const virtualShown = virtualized && fullList === "shown";
  const items = (transcript?.items ?? messages) as readonly (MobileConversationMessage | TranscriptItem<ReplicatedMessageLike>)[];
  const itemKey = (item: (typeof items)[number]) => "kind" in item ? item.key : item.id;
  /** The first row drawn plainly. It stays the first while rows arrive, or a chat grows long, so nothing above moves. */
  const plainFrom = useRef<string | undefined>(undefined);
  let plainStart = 0;
  if (virtualized && !virtualShown) {
    plainStart = items.findIndex((item) => itemKey(item) === plainFrom.current);
    if (plainStart < 0) plainStart = Math.max(0, items.length - WARM_HISTORY_MAX_TURNS);
  }
  plainFrom.current = items[plainStart] && itemKey(items[plainStart]!);
  const transcriptMode = virtualShown ? "virtualized" : "regular";
  const { selection, dismiss } = useTranscriptSelection(
    transcriptMode === "virtualized" ? virtualContainerRef : scrollRef,
    Boolean(onRecommendationDraft) && hasActiveConversation,
    transcriptMode,
    `${messages[0]?.id ?? ""}:${lastMessage?.id ?? ""}`,
  );
  const selectionActions = selection && onRecommendationDraft ? (
    <LiveSelectionActions
      key={selection.text}
      selection={selection}
      onAction={(action) => onRecommendationDraft(selectionActionDraft(action, selection.text))}
      onClose={() => { window.getSelection()?.removeAllRanges(); dismiss(); }}
      touchFriendly
    />
  ) : null;
  const messageIds = useMemo(() => transcript ? visibleMessageIds(transcript.items as ReplicatedTranscript["items"])
    : messages.filter((message) => message.role !== "assistant" || message.text || message.parts?.length).map((message) => message.id),
  [transcript?.items, transcript ? undefined : allMessages]);
  const entrances = useMessageEntrances(messageIds);
  /** Who spoke before each message, for the space between turns. Rows of a virtual list are not siblings, so CSS cannot see it. */
  const spokeBefore = useMemo(() => {
    const rows = transcript ? transcriptMessages(transcript.items as ReplicatedTranscript["items"]).map((message) => ({ id: message.messageId, role: message.role })) : messages;
    return new Map(rows.map((message, index) => [message.id, rows[index - 1]?.role]));
  }, [transcript?.items, transcript ? undefined : allMessages]);
  const thinking = busy && lastMessage?.role === "user";
  /** Changes when a row comes or goes, not when a reply grows. */
  const rowsSignature = `${entrances.arrivals}:${thinking}:${progress ?? ""}`;
  const contentSignature = `${rowsSignature}:${messageCount}:${transcript?.items.at(-1)?.key ?? ""}:${lastMessage?.id ?? ""}:${lastMessage?.text.length ?? 0}:${lastMessage?.parts?.map((part) => `${part.partId}:${part.status}:${"text" in part ? part.text.length : ""}`).join(",") ?? ""}:${busy}:${screenFrame?.captureId ?? ""}`;

  const previousCount = useRef(messageCount);
  const virtualScrollerRef = useRef<HTMLElement | null>(null);
  /** Where the last row rested, and until when a change of its place is a row coming or going. */
  const rested = useRef<{ rows: string; until: number; row?: Element; top: number }>({ rows: rowsSignature, until: 0, top: 0 });
  /** Keeps the end in view while pinned, and lets the rows glide there when one came or went. */
  const rest = () => {
    const virtual = virtualScrollerRef.current;
    const scroller = scrollRef.current ?? virtual;
    if (!scroller) return;
    if (pinnedRef.current) scroller.scrollTop = scroller.scrollHeight;
    const offset = (row: Element) => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const { until, row, top } = rested.current;
    if (pinnedRef.current && !reducedMotion && row?.isConnected && performance.now() < until) glideFrom(scroller, top - offset(row));
    const last = [...scroller.querySelectorAll("[data-role]")].at(-1);
    rested.current = { ...rested.current, row: last, top: last ? offset(last) : 0 };
    if (virtual && scroller !== virtual) takeOver(scroller, virtual);
  };
  /** Puts the measured list in place of the plain rows once the row being read rests at the same spot in both. */
  const takeOver = (plain: HTMLElement, virtual: HTMLElement) => {
    const pinned = pinnedRef.current;
    // While following the end, wait for a still moment. A reader further up needs it only near the first plain row.
    if (pinned ? performance.now() < rested.current.until : plain.scrollTop > plain.clientHeight / 2) return;
    const edge = plain.getBoundingClientRect().top;
    const rows = [...plain.querySelectorAll("[data-message-id]")];
    const read = pinned ? rows.at(-1) : rows.find((row) => row.getBoundingClientRect().bottom > edge);
    if (!read) return;
    const id = read.getAttribute("data-message-id");
    if (pinned) virtual.scrollTop = virtual.scrollHeight;
    const same = [...virtual.querySelectorAll("[data-message-id]")].find((row) => row.getAttribute("data-message-id") === id);
    if (!same) {
      const index = items.findIndex((item) => "kind" in item ? transcriptMessageIds(item).includes(id!) : item.id === id);
      if (!pinned && index >= 0) virtualRef.current?.scrollToIndex({ index, align: "start" });
      return;
    }
    const shift = same.getBoundingClientRect().top - read.getBoundingClientRect().top;
    if (Math.abs(shift) >= ROUNDING_PX) {
      if (!pinned) virtual.scrollTop += shift;
      return;
    }
    rested.current = { ...rested.current, row: undefined };
    setFullList("shown");
  };
  const restRef = useRef(rest);
  restRef.current = rest;
  useLayoutEffect(() => {
    const firstPopulation = previousCount.current === 0 && messageCount > 0;
    previousCount.current = messageCount;
    if (firstPopulation) pinnedRef.current = true;
    if (rested.current.rows !== rowsSignature) rested.current = { ...rested.current, rows: rowsSignature, until: performance.now() + ARRIVED_AFTER_MS };
    restRef.current();
  }, [contentSignature, rowsSignature, virtualShown, messageCount, transcript?.items]);
  useEffect(() => {
    if (!virtualized || fullList === "shown") return;
    if (fullList === "measuring") {
      const timer = setInterval(() => restRef.current(), 50);
      return () => clearInterval(timer);
    }
    const timer = setTimeout(() => setFullList("measuring"), ARRIVED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [virtualized, fullList, entrances.arrivals]);
  const readerMoved = useRef(false);
  const markReader = () => { readerMoved.current = true; };
  const scrolledTo = useRef({ top: 0, height: 0 });
  /** Rows that settle late move the end away as well, and that must not stop the chat from following it. Only a
   * reader moves up through a chat whose height stays the same, by touch, VoiceOver or a tap on the status bar. */
  const leftByReader = (node: HTMLElement) => {
    const { top, height } = scrolledTo.current;
    scrolledTo.current = { top: node.scrollTop, height: node.scrollHeight };
    if (node.scrollHeight === height && node.scrollTop < top - 1) markReader();
    return readerMoved.current;
  };
  const onVirtualHeight = () => restRef.current();
  /** The reader's own scroll decides at once; the list reports its end only after measuring again. */
  const onVirtualScroll = (event: UIEvent<HTMLElement>) => {
    const node = event.currentTarget;
    if (!virtualShown || node !== event.target || !leftByReader(node)) return;
    if (node.scrollHeight - node.scrollTop - node.clientHeight <= MOBILE_TRANSCRIPT_END_TOLERANCE) return;
    pinnedRef.current = false;
    setAwayFromEnd(true);
  };
  const onVirtualEnd = (atEnd: boolean) => {
    if (!virtualShown) return;
    if (!atEnd && pinnedRef.current && !readerMoved.current) {
      restRef.current();
      return;
    }
    if (atEnd) readerMoved.current = false;
    pinnedRef.current = atEnd;
    setAwayFromEnd(!atEnd);
  };
  useEffect(() => {
    const scroll = scrollRef.current;
    const virtualContainer = virtualContainerRef.current;
    const viewport = scroll ?? virtualContainer;
    if (!viewport) return;
    let frame = 0;
    const composerFocused = () => document.activeElement?.matches('textarea[aria-label="Message to Avatar"]') ?? false;
    const showLatest = () => {
      if (!pinnedRef.current && !composerFocused()) return;
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
      else virtualRef.current?.autoscrollToBottom();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (scroll) scroll.scrollTop = scroll.scrollHeight;
        else virtualRef.current?.autoscrollToBottom();
      });
    };
    const onFocus = () => {
      if (!composerFocused()) return;
      pinnedRef.current = true;
      showLatest();
    };
    const observer = new ResizeObserver(showLatest);
    observer.observe(viewport);
    // Content can grow with no new message, as when the composer expands. Follow it only at the end.
    const contentObserver = new ResizeObserver(() => { if (pinnedRef.current) showLatest(); });
    if (scroll?.firstElementChild) contentObserver.observe(scroll.firstElementChild, { box: "border-box" });
    document.addEventListener("focusin", onFocus);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      contentObserver.disconnect();
      document.removeEventListener("focusin", onFocus);
    };
  }, [virtualShown, hasActiveConversation]);

  const scrollToEnd = () => {
    pinnedRef.current = true;
    readerMoved.current = false;
    setAwayFromEnd(false);
    const behavior = reducedMotion ? "auto" : "smooth";
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollTo({ top: scroll.scrollHeight, behavior });
    else virtualRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior });
  };
  const scrollToEndButton = awayFromEnd ? (
    <button type="button" className="mobile-scroll-to-end" aria-label="Scroll to latest message" onClick={scrollToEnd}>
      <ChevronDown className="size-5" aria-hidden="true" />
    </button>
  ) : null;

  const renderMessage = (message: MobileConversationMessage) => <div key={message.id} data-role={message.role} data-after={spokeBefore.get(message.id)} data-message-id={message.id} {...entrances.of(message.id)}>
    {voiceCallOf(message.id)?.end ? <VoiceCallMarker callId={voiceCallOf(message.id)!.callId} text={message.text} touchFriendly
      onOpen={onOpenVoiceCall ? () => onOpenVoiceCall(voiceCallOf(message.id)!.callId, message.text) : undefined} />
    : <AgentDirectory.Provider value={agentDirectory}><BeautifulMessage
      conversational
      foldLongUserText
      actionsWhenSettled
      showThinking={showThinking}
      showDiagnostics={showDiagnostics}
      loadToolResultImage={loadToolResultImage}
      onOpenReport={onOpenReport}
      message={message}
      pending={busy && message.id === lastMessage?.id && message.role === "assistant" && !message.text}
      speaking={speakingMessageId === message.id}
      speechPreparing={speechPreparing}
      onSpeak={(text) => onSpeak(message.id, text)}
      onStopSpeaking={onStopSpeaking}
      onRetry={regenerateFor(message)}
      onRecommendationDraft={onRecommendationDraft}
      onDelete={onDeleteMessages ? () => onDeleteMessages([message.id, ...(message.failure ? [message.failure.messageId] : [])]) : undefined}
      touchFriendly
    /></AgentDirectory.Provider>}
  </div>;
  const renderItem = (item: TranscriptItem<ReplicatedMessageLike>) => <TranscriptItemView
    key={item.key}
    item={item}
    selection={divergenceSelection}
    renderMessage={(message) => renderMessage(toBeautifulMessage(message))}
    onAskAgain={onAskAgain}
  />;
  const footer = <>
    {progress ? <ConnectionProgress label={progress} /> : null}
    {thinking ? <div className={`${MESSAGE_ENTER_CLASS} mx-auto w-full max-w-[720px] px-4 py-3 sm:px-6`}><ThinkingState live={{ text: "", status: "pending" }} /></div> : null}
  </>;

  const renderRow = (item: (typeof items)[number]) => "kind" in item ? renderItem(item) : renderMessage(item);
  const plain = virtualShown ? null : (
    <div key="plain" ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain" aria-live="polite"
      {...(virtualized ? {} : { role: "region", "aria-label": "Messages" })} onTouchMove={markReader} onWheel={markReader} onKeyDown={markReader} onScroll={(event) => {
        const node = event.currentTarget;
        const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight <= MOBILE_TRANSCRIPT_END_TOLERANCE;
        const byReader = leftByReader(node);
        if (atEnd) readerMoved.current = false;
        else if (pinnedRef.current && !byReader) return;
        pinnedRef.current = atEnd;
        setAwayFromEnd(!atEnd);
        // The reader is about to run out of plain rows, so the rest of the history has to be there.
        if (virtualized && fullList === "off" && !atEnd && node.scrollTop < node.clientHeight / 2) setFullList("measuring");
      }}>
      {/* A short history rests on the composer, as a chat does, rather than under the header. */}
      <div className="mobile-chat-transcript-content flex min-h-full flex-col justify-end" style={{ paddingBottom: "calc(var(--assistant-composer-height, 0px) + 1rem)" }}>
        {notice}
        {items.slice(plainStart).map(renderRow)}
        {footer}
      </div>
      {selectionActions}
      {screenFrame ? <FloatingAgentScreen anchor={scrollRef} {...screenFrame} /> : null}
    </div>
  );
  if (virtualized) {
    return <div ref={virtualContainerRef} className="relative flex min-h-0 flex-1 flex-col" role="region" aria-label="Messages" data-transcript-mode="virtualized" data-transcript-total={messageCount}>
      {plain}
      {fullList === "off" ? null : <div key="full" className={virtualShown ? "flex min-h-0 flex-1 flex-col" : "invisible absolute inset-0 flex flex-col"}>
        <Virtuoso
          ref={virtualRef}
          scrollerRef={(element) => { virtualScrollerRef.current = element instanceof HTMLElement ? element : null; }}
          totalListHeightChanged={onVirtualHeight}
          onScroll={onVirtualScroll}
          onTouchMove={markReader}
          onWheel={markReader}
          onKeyDown={markReader}
          className="min-h-0 flex-1 overscroll-contain overflow-x-hidden!"
          data={items}
          computeItemKey={(_index, item) => itemKey(item)}
          initialItemCount={12}
          initialTopMostItemIndex={items.length - 1}
          alignToBottom
          increaseViewportBy={MOBILE_TRANSCRIPT_OVERSCAN}
          atBottomThreshold={MOBILE_TRANSCRIPT_END_TOLERANCE}
          atBottomStateChange={onVirtualEnd}
          itemContent={(_index, item) => renderRow(item)}
          context={{ notice, footer }}
          components={VIRTUAL_EDGES}
        />
      </div>}
      {virtualShown ? selectionActions : null}
      {scrollToEndButton}
      {virtualShown && screenFrame ? <FloatingAgentScreen anchor={virtualContainerRef} {...screenFrame} /> : null}
    </div>;
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {plain}
      {scrollToEndButton}
    </div>
  );
}

/** The worker one message_agent delivery started, named by its profile's thread. Mobile has no worker view to open. */
function messagedAgent(
  projections: ConversationWorkspaceClientSnapshot["projections"] | undefined,
  delivery: AgentDelivery,
  open?: (conversationId: string) => void,
): AgentRecipient {
  const name = delivery.profileId ? projections?.[delivery.profileId]?.conversation.title : undefined;
  const worker = delivery.deliveryId
    ? Object.values(projections ?? {}).find((projection) => projection.runs.some((run) => run.runId === `bot:${delivery.deliveryId}`))
    : undefined;
  const run = worker?.runs.at(-1);
  const awaiting = worker?.approvals.some((approval) => approval.status === "pending" && approval.runId === run?.runId);
  return {
    ...(name && name !== "Task" ? { name } : {}),
    ...(worker ? { status: agentStatus(worker.conversation.latestRunState, run?.errorCode, awaiting) } : {}),
    ...(worker && open ? { thread: {
      id: worker.conversation.conversationId,
      title: worker.conversation.title,
      open: () => open(worker.conversation.conversationId),
    } } : {}),
  };
}

/** Kept outside the component: a new component each render would mount the edges again and restart their motion. */
const VIRTUAL_EDGES = {
  Header: ({ context }: { context?: { notice?: ReactNode } }) => <><div className="mobile-chat-top-spacer" aria-hidden="true" />{context?.notice}</>,
  Footer: ({ context }: { context?: { footer?: ReactNode } }) => <>{context?.footer}<div aria-hidden="true" style={{ height: "calc(var(--assistant-composer-height, 0px) + 1rem)" }} /></>,
};

export const MOBILE_VIRTUALIZATION_THRESHOLD = 200;
/** Rows with fractional heights round their scroll position by up to a pixel in each list. */
const ROUNDING_PX = 2;
/** How close to the end still counts as at the end. Following resumes only there. */
const MOBILE_TRANSCRIPT_END_TOLERANCE = 8;
/** Rows rendered beyond each edge of the viewport, so a fling does not show blank space. */
const MOBILE_TRANSCRIPT_OVERSCAN = { top: 500, bottom: 500 };

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
      query?.addEventListener("change", onChange);
      return () => query?.removeEventListener("change", onChange);
    },
    () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
    () => false,
  );
}

function transcriptMessageIds(item: TranscriptItem<ReplicatedMessageLike>): string[] {
  return item.kind === "message" ? [item.message.messageId]
    : item.divergence.branches.flatMap((branch) => branch.items.flatMap(transcriptMessageIds));
}

/** Messages in a replicated transcript, including every branch of every divergence. */
export function transcriptMessageCount(items: readonly TranscriptItem<ReplicatedMessageLike>[]): number {
  let count = 0;
  for (const item of items) {
    if (item.kind === "message") count += 1;
    else for (const branch of item.divergence.branches) count += transcriptMessageCount(branch.items);
  }
  return count;
}

function hostVoiceNotice(status: MessageSpeechVoiceStatus, model: "omnivoice" | "pocket"): string {
  const label = model === "pocket" ? "Pocket TTS" : "OmniVoice";
  if (status.installed) return `${label} is ready on your computer (${status.voiceName}).`;
  if (status.installing) return `Your computer is downloading ${label}: ${status.message || "setting up…"}`;
  if (status.state === "error") return `${label} setup failed on your computer: ${status.message}`;
  return `${label} isn’t set up on your computer yet.`;
}

const enrollmentLabels = { unenrolled: "Not connected", enrolling: "Connecting…", enrolled: "Connected", error: "Couldn’t connect" } as const;

function ClientSettings({
  open,
  onOpenChange,
  accountControl,
  state,
  enrolledHostDeviceId,
  enrollmentStatus,
  connectionMessage,
  hostModelCatalog,
  harnessFleet,
  localDeviceId,
  accountDevices,
  forgottenDevices,
  onRemoveOfflineDevice,
  meshChat,
  harnesses,
  onSelect,
  tts,
  onTtsSourceChange, onTtsHostModelChange,
  onTtsModelChange,
  onTtsVoiceChange,
  onTtsSpeedChange,
  onTtsAutoReadChange,
  clientReferenceName, onClientReferenceChange, onPrepareClientVoice, onPreviewClientVoice, onStopClientVoice,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  accountControl?: ReactNode;
  state: MobileUiState;
  enrolledHostDeviceId?: string;
  enrollmentStatus: "unenrolled" | "enrolling" | "enrolled" | "error";
  connectionMessage?: string;
  hostModelCatalog?: DeviceModelCatalog;
  harnessFleet?: HarnessFleetProjection;
  localDeviceId?: string;
  accountDevices?: readonly BrowserAccountDevice[];
  forgottenDevices: readonly string[];
  onRemoveOfflineDevice?(deviceId: string): Promise<void>;
  meshChat: MobileBrowserMeshChat | null;
  harnesses: Readonly<Record<string, HarnessDescriptor>>;
  onSelect(id: string): void;
  tts: {
    source: "device" | "host"; hostModel: "omnivoice" | "pocket";
    model: TtsModelId;
    voice: KittenVoice;
    speed: number;
    autoRead: boolean;
    state: LocalTtsState;
  };
  onTtsSourceChange(source: "device" | "host"): void;
  onTtsHostModelChange(model: "omnivoice" | "pocket"): void;
  onTtsModelChange(model: TtsModelId): void;
  onTtsVoiceChange(voice: KittenVoice): void;
  onTtsSpeedChange(speed: number): void;
  onTtsAutoReadChange(enabled: boolean): void;
  clientReferenceName: string;
  onClientReferenceChange(reference?: File): Promise<void>;
  onPrepareClientVoice(): Promise<void>;
  onPreviewClientVoice(): Promise<void>;
  onStopClientVoice(): void;
}) {
  const [lockKeepsCall, setLockKeepsCall] = useState(readLockKeepsCall);
  const [hostCatalog, setHostCatalog] = useState<DeviceModelCatalog>();
  const enrolledHostDevice = enrolledHostDeviceId
    ? state.devices.find((device) => device.id === enrolledHostDeviceId)
    : undefined;
  const enrolledHostOnline = Boolean(
    enrolledHostDeviceId
    && enrolledHostDevice?.status === "online"
    && enrolledHostDevice.hasLlm
    && enrolledHostDevice.routable,
  );
  const projectedCatalog = hostCatalog?.deviceId === enrolledHostDeviceId
    ? hostCatalog
    : hostModelCatalog?.deviceId === enrolledHostDeviceId
      ? hostModelCatalog
      : undefined;
  // The on-device backup lists the host's ready models; model choice itself lives in Profiles.
  useEffect(() => {
    let cancelled = false;
    setHostCatalog(hostModelCatalog?.deviceId === enrolledHostDeviceId ? hostModelCatalog : undefined);
    if (open && meshChat && enrolledHostDeviceId && enrolledHostOnline && typeof meshChat.hostModelCatalog === "function") {
      void meshChat.hostModelCatalog().then((catalog) => {
        if (!cancelled && catalog.deviceId === enrolledHostDeviceId) setHostCatalog(catalog);
      }).catch(() => undefined);
    }
    return () => { cancelled = true; };
    // hostModelCatalog seeds the cache; refresh only when the host or sheet changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, meshChat, enrolledHostDeviceId, enrolledHostOnline]);

  const [hostVoice, setHostVoice] = useState<{ model: "omnivoice" | "pocket"; status: MessageSpeechVoiceStatus }>();
  const [hostVoiceError, setHostVoiceError] = useState("");
  const hostVoiceRequestRef = useRef(0);
  const hostVoiceInstallPendingRef = useRef(false);
  async function checkHostVoice(model: "omnivoice" | "pocket", install: boolean): Promise<void> {
    if (!meshChat || !enrolledHostDeviceId) return;
    // A status read must not overtake the install request and report the pre-install state.
    if (!install && hostVoiceInstallPendingRef.current) return;
    const request = ++hostVoiceRequestRef.current;
    if (install) { setHostVoiceError(""); hostVoiceInstallPendingRef.current = true; }
    try {
      const status = await meshChat.ensureHostVoice(model, install);
      if (request === hostVoiceRequestRef.current) { setHostVoice({ model, status }); setHostVoiceError(""); }
    } catch (error) {
      if (request === hostVoiceRequestRef.current) setHostVoiceError(error instanceof Error ? error.message : String(error));
    } finally {
      if (install && request === hostVoiceRequestRef.current) hostVoiceInstallPendingRef.current = false;
    }
  }
  const hostVoiceKey = open && meshChat && enrolledHostDeviceId && tts.source === "host" ? tts.hostModel : undefined;
  const hostVoiceInstalling = hostVoice?.model === hostVoiceKey && hostVoice?.status.installing === true;
  useEffect(() => {
    if (!hostVoiceKey) { setHostVoice(undefined); return; }
    if (hostVoice?.model !== hostVoiceKey) void checkHostVoice(hostVoiceKey, false);
    if (!hostVoiceInstalling) return;
    const poll = setInterval(() => void checkHostVoice(hostVoiceKey, false), 5_000);
    return () => clearInterval(poll);
    // checkHostVoice reads the current mesh and host from this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostVoiceKey, hostVoiceInstalling, meshChat, enrolledHostDeviceId]);
  const voiceSettings = (
    <SettingsSection title="Avatar’s voice" aria-label="Speech playback">
      <SettingsRow title="Speech comes from"
        control={<SelectControl label="Speech comes from" value={tts.source} onChange={source => {
          onTtsSourceChange(source as "device" | "host");
          // Choosing the host is the user's request to set up that voice there.
          if (source === "host") void checkHostVoice(tts.hostModel, true);
        }}
          options={[{ id: "device", label: "This device" }, { id: "host", label: "My computer" }]} />} />
      {tts.source === "host" ? <>
        <SettingsRow title="Voice"
          control={<SelectControl label="Voice" value={tts.hostModel} onChange={model => {
            onTtsHostModelChange(model as "omnivoice" | "pocket");
            void checkHostVoice(model as "omnivoice" | "pocket", true);
          }}
            options={[{ id: "omnivoice", label: "OmniVoice" }, { id: "pocket", label: "Pocket TTS" }]} />} />
        {hostVoiceKey ? <div className="flex flex-wrap items-center justify-between gap-2" aria-label="Host voice setup">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground" role="status">
            {hostVoiceError || (hostVoice?.model === hostVoiceKey ? hostVoiceNotice(hostVoice.status, hostVoiceKey) : "Checking the voice on your computer…")}
          </p>
          {hostVoice?.model === hostVoiceKey && !hostVoice.status.installed && !hostVoice.status.installing
            ? <Button type="button" size="sm" variant="outline" onClick={() => void checkHostVoice(hostVoiceKey, true)}>Download there</Button>
            : null}
        </div> : null}
      </> : <>
      <SettingsRow title="Speech model"
        control={<SelectControl label="Speech model" value={tts.model} onChange={model => onTtsModelChange(model as TtsModelId)} options={[
          { id: "pocket", label: "Pocket TTS", description: "Can copy a voice · 218 MB" },
          { id: "omnivoice", label: "OmniVoice", description: "Only on your computer", disabled: true },
          { id: "kitten", label: "KittenTTS Nano", description: "Small and fast · 28 MB" },
          { id: "kokoro", label: "Kokoro", description: "One voice · 93 MB" },
        ]} />} />
      {tts.model === "pocket" ? <>
        <SettingsRow title="Voice clip"
          description="A clear clip, 3 to 10 seconds long. It stays on this device."
          status={clientReferenceName}>
          <input aria-label="Reference audio" type="file" accept="audio/*" className="block w-full py-2.5" onChange={event => {
            const file = event.target.files?.[0];
            if (file) void onClientReferenceChange(file);
            event.target.value = "";
          }} />
        </SettingsRow>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={["downloading", "loading", "generating", "playing"].includes(tts.state.phase)} onClick={() => void onPrepareClientVoice()}>Prepare</Button>
          <Button type="button" size="sm" variant="outline" disabled={["downloading", "loading", "generating", "playing"].includes(tts.state.phase)} onClick={() => void onPreviewClientVoice()}>Preview</Button>
          {["downloading", "loading", "generating", "playing"].includes(tts.state.phase) ? <Button type="button" size="sm" variant="ghost" onClick={onStopClientVoice}>Stop</Button> : null}
          <Button type="button" size="sm" variant="ghost" disabled={["downloading", "loading", "generating", "playing"].includes(tts.state.phase)} onClick={() => void onClientReferenceChange()}>Remove clip</Button>
        </div>
        <div className="grid gap-1">
        <p className="text-xs text-muted-foreground"><a href="https://github.com/kyutai-labs/pocket-tts" target="_blank" rel="noreferrer">Pocket TTS by Kyutai</a> · <a href="https://github.com/thewh1teagle/pocket-tts-onnx" target="_blank" rel="noreferrer">ONNX runtime by thewh1teagle</a> · CC BY 4.0</p>
        </div>
      </> : tts.model === "kitten" ? <SettingsRow title="Voice"
        control={<SelectControl label="Voice" value={tts.voice} onChange={voice => onTtsVoiceChange(voice as KittenVoice)} options={KITTEN_TTS_MODEL.voices.map(id => ({ id, label: id }))} />} /> : null}
      </>}
      <SettingsRow title="Speed"
        control={<SelectControl label="Speed" value={String(tts.speed)} onChange={speed => onTtsSpeedChange(Number(speed))} options={[0.75, 1, 1.25, 1.5].map(speed => ({ id: String(speed), label: `${speed}×` }))} />} />
      <ToggleField label="Read replies aloud" selected={tts.autoRead} onChange={onTtsAutoReadChange} />
      {isNativeShell() ? <ToggleField label="Keep calls going when I lock my iPhone" selected={lockKeepsCall}
        description="Turn off to use the iPhone call screen instead. Applies to your next call."
        onChange={enabled => { writeLockKeepsCall(enabled); setLockKeepsCall(enabled); }} /> : null}
      {tts.state.phase !== "idle" ? (
        <div role={tts.state.phase === "error" ? "alert" : "status"} className="space-y-2 text-xs text-muted-foreground">
          <p>{tts.state.message}</p>
          {tts.state.phase === "downloading" && tts.state.totalBytes ? <>
            <progress aria-label="Voice download" value={tts.state.currentBytes ?? 0} max={tts.state.totalBytes} className="w-full" />
            <p className="text-xs">{((tts.state.currentBytes ?? 0) / 1_000_000).toFixed(1)} / {(tts.state.totalBytes / 1_000_000).toFixed(1)} MB</p>
          </> : null}
        </div>
      ) : null}
    </SettingsSection>
  );

  const localInference = localInferenceSummary(
    enrolledHostDeviceId,
    enrolledHostDevice?.name ?? enrolledHostDeviceId,
    enrolledHostOnline,
    false,
    projectedCatalog,
    undefined,
  );

  const roleRoutingStorage = useMemo<MobileRoleRoutingStorage>(() => ({
    async loadRoleRouting() {
      try {
        const raw = globalThis.localStorage?.getItem("assistant.mobile.role-routing.v1");
        if (!raw) return undefined;
        return roleRoutingConfigurationSchema.parse(JSON.parse(raw));
      } catch {
        return undefined;
      }
    },
    async saveRoleRouting(routing) {
      globalThis.localStorage?.setItem("assistant.mobile.role-routing.v1", JSON.stringify(routing ?? EMPTY_MOBILE_ROLE_ROUTING));
    },
  }), []);
  const onDeviceClient = useMemo(() => createOnDeviceModelClient(), []);

  const profileSettings = <>
    <ProfilesSettings replica={meshChat?.profileReplica}
      computers={state.devices.filter((device) => device.hasLlm).map((device) => ({ id: device.id, name: device.name }))} />
    {localDeviceId ? <OnDeviceModelSettings
      client={onDeviceClient}
      storage={roleRoutingStorage}
      phoneDeviceId={localDeviceId}
      host={enrolledHostDeviceId ? {
        deviceId: enrolledHostDeviceId,
        displayName: enrolledHostDevice?.name ?? enrolledHostDeviceId,
        online: enrolledHostOnline,
      } : undefined}
      hostCatalog={projectedCatalog}
      profiles={(Object.values(harnesses).length
        ? Object.values(harnesses)
        : [{ profileId: "default", displayName: "Avatar" } as HarnessDescriptor]
      ).map(harness => ({
        profileId: harness.profileId,
        displayName: harness.displayName,
      }))}
      executeRemote={async input => {
        if (!meshChat) throw new Error("Connect to your computer first.");
        return meshChat.executeProfileRoleOnHost(input);
      }}
      active={open}
    /> : null}
  </>;

  const accountLedger = useAccountDeviceLedger(undefined, localDeviceId);
  const entitlementDenial = useSyncExternalStore(subscribeAccountEntitlementDenial, lastAccountEntitlementDenial, () => null);
  const entitlementBlocked = entitlementDenial?.reason === "device-limit"
    || entitlementDenial?.reason === "hosted-cap"
    || entitlementDenial?.reason === "device-revoked";
  const deviceSettings = (
    <>
    <SettingsSection title="Your computer" aria-label="Avatar host connection">
      <SettingsRow title={<span className="inline-flex items-center gap-2"><ShieldCheck className="size-4 shrink-0 text-primary" aria-hidden="true" />{enrolledHostDevice?.name ?? "Looking for a computer"}</span>}
        control={<span className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{enrolledHostDeviceId && !enrolledHostOnline ? "Offline" : enrollmentLabels[enrollmentStatus]}</span>} />
      {enrolledHostDeviceId ? (
        <div role="status" aria-label="Host local inference status">
          <SettingsRow title="Models on it" description={localInference.detail}
            status={localInference.meta || undefined}
            control={<span className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{localInference.badge}</span>} />
        </div>
      ) : null}
      {enrolledHostDeviceId ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Connection details</summary>
          <code className="mt-2 block break-all text-xs">{enrolledHostDeviceId}</code>
        </details>
      ) : null}
      {connectionMessage ? (
        <p role={enrollmentStatus === "error" ? "alert" : undefined} className={enrollmentStatus === "error" ? "whitespace-pre-line text-xs text-destructive [overflow-wrap:anywhere]" : "text-xs text-muted-foreground"}>
          {connectionMessage}
        </p>
      ) : null}
    </SettingsSection>
    <DevicesSettings devices={state.devices} accountDevices={accountDevices} localDeviceId={localDeviceId}
      account={accountLedger.ready ? {
        devices: accountLedger.devices, removedDevices: accountLedger.removedDevices,
        notice: accountDeviceNotice({ ...accountLedger, message: accountLedger.message || (entitlementBlocked ? entitlementDenial?.message : "") }),
        onRemove: accountLedger.remove, onRestore: accountLedger.restore,
      } : undefined}
      enrolledHostDeviceId={enrolledHostDeviceId}
      forgotten={forgottenDevices} onRemove={onRemoveOfflineDevice} />
    </>
  );

  const sections = buildAvatarSettingsDestinations("mobile", {
    appearance: <AppearanceSettings />,
    voice: voiceSettings,
    models: profileSettings,
    devices: deviceSettings,
    account: accountControl ?? <SettingsSection title="Account" description="Not available in this preview." />,
    updates: <HostUpdatesSettings remote hostId={enrolledHostDeviceId ?? "unpaired"}
      hostName={state.devices.find(device => device.id === enrolledHostDeviceId)?.name ?? "your computer"}
      connected={enrollmentStatus === "enrolled" && Boolean(meshChat) && enrolledHostOnline}
      request={request => { if (!meshChat) throw new Error("Connect to your computer first."); return meshChat.requestHostMaintenance(request); }} />,
  }, {
  });

  return <Sheet.Root open={open} onOpenChange={onOpenChange}>
    <Sheet.Portal>
      <Sheet.Backdrop className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" />
      <Sheet.Viewport className="mobile-settings-overlay fixed inset-0 z-50">
        <Sheet.Popup className="mobile-settings-dialog bg-background text-foreground outline-none" aria-label="Avatar settings">
          <Sheet.Title className="sr-only">Avatar settings</Sheet.Title>
          <SettingsLayout onClose={() => onOpenChange(false)} sections={sections} />
        </Sheet.Popup>
      </Sheet.Viewport>
    </Sheet.Portal>
  </Sheet.Root>;
}

function MobileMemorySheet({
  open,
  onOpenChange,
  conversationId,
  meshChat,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  conversationId?: string;
  meshChat: MobileBrowserMeshChat | null;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<MemoryControlResult>();
  const [selected, setSelected] = useState<MemoryRecordSummary>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function request(
    kind: "list" | "search" | "inspect",
    input?: string,
  ): Promise<void> {
    if (!meshChat || !conversationId) {
      setError("Connect to your computer to see what Avatar remembers.");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const next = await meshChat.requestAssistantMemory(
        conversationId,
        kind === "list"
          ? { kind: "list", limit: 20 }
          : kind === "search"
            ? { kind: "search", query: input?.trim() || "", limit: 20 }
            : { kind: "inspect", memoryId: input || "" },
      );
      setResult(next);
      setSelected(kind === "inspect" ? next.records[0] : undefined);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) {
      setSelected(undefined);
      return;
    }
    void request("list");
    // The selected Assistant identity is immutable while this sheet is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, conversationId]);

  return (
    <Sheet.Root open={open} onOpenChange={onOpenChange}>
      <Sheet.Portal>
        <Sheet.Backdrop className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" />
        <Sheet.Viewport className="fixed inset-0 z-50 flex justify-end">
          <Sheet.Popup className="mobile-side-sheet flex h-full w-[min(24rem,92vw)] flex-col bg-sidebar p-4 text-sidebar-foreground shadow-[var(--shadow-floating)]">
            <header className="mb-4 flex items-center justify-between">
              <div>
                <Sheet.Title className="font-semibold">Memory</Sheet.Title>
              </div>
              <Sheet.Close
                render={<Button variant="ghost" size="icon" aria-label="Close memory" />}
              >
                <X className="size-4" />
              </Sheet.Close>
            </header>
            <form
              className="mb-3 flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (query.trim()) void request("search", query);
                else void request("list");
              }}
            >
              <Input
                aria-label="Search memories"
                placeholder="Search memories"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button
                type="submit"
                size="icon"
                variant="outline"
                aria-label="Search memories"
                title="Search memories"
                disabled={loading}
              >
                <Search className="size-4" />
              </Button>
            </form>
            {error ? (
              <p className="mb-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {selected ? (
                <article className="rounded-xl bg-secondary/60 p-4">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="mb-2"
                    onClick={() => {
                      setSelected(undefined);
                      void request(query.trim() ? "search" : "list", query);
                    }}
                  >
                    Back
                  </Button>
                  <h2 className="font-medium">{selected.title}</h2>
                  <p className="mt-2 whitespace-pre-wrap text-sm">{selected.summary}</p>
                  <details className="mt-3 text-xs text-muted-foreground">
                    <summary className="cursor-pointer">Why this is remembered</summary>
                    <p className="mt-1">{memoryTrustLabel(selected)}</p>
                    {selected.provenance.observedAt ? (
                      <p>{memoryObservedLabel(selected.provenance.observedAt)}</p>
                    ) : null}
                    {selected.provenance.sourceMessageIds.length ? (
                      <p>
                        Based on {selected.provenance.sourceMessageIds.length}
                        {" "}conversation source
                        {selected.provenance.sourceMessageIds.length === 1 ? "" : "s"}.
                      </p>
                    ) : null}
                  </details>
                </article>
              ) : loading && !result ? (
                <p className="p-3 text-sm text-muted-foreground">Loading…</p>
              ) : result?.records.length ? (
                <ul className="space-y-1" aria-label="Avatar memories">
                  {result.records.map((record) => (
                    <li key={record.memoryId}>
                      <button
                        type="button"
                        className="min-h-11 w-full rounded-xl bg-secondary/50 p-3 text-left transition-colors hover:bg-accent"
                        onClick={() => void request("inspect", record.memoryId)}
                      >
                        <strong className="block truncate text-sm">{record.title}</strong>
                        <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">
                          {record.summary}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="rounded-xl bg-secondary/55 p-4 text-sm text-muted-foreground">
                  Nothing here yet.
                </p>
              )}
            </div>
          </Sheet.Popup>
        </Sheet.Viewport>
      </Sheet.Portal>
    </Sheet.Root>
  );
}

function memoryTrustLabel(record: MemoryRecordSummary): string {
  switch (record.provenance.trustClass) {
    case "explicit_user":
      return "Remembered from something you said";
    case "user_approved":
      return "Saved with your approval";
    case "assistant_inference":
      return "Inferred by Avatar";
    case "tool_evidence":
      return "Learned from a tool result";
    case "untrusted_external":
      return "Unverified external information";
  }
}

function memoryObservedLabel(observedAt: string): string {
  const value = new Date(observedAt);
  return Number.isNaN(value.getTime())
    ? "Observation time unavailable"
    : `Observed ${value.toLocaleString()}`;
}

function projectWorkspaceMessages(
  messages: CanonicalConversationMessage[],
  streaming: ConversationWorkspaceClientSnapshot["projections"][string]["streaming"],
): MobileConversationMessage[] {
  const streamingByMessage = new Map(streaming.map((stream) => [stream.messageId, stream]));
  return messages.map((message) => {
    const settled = message.status === "final" || message.status === "error" || message.status === "cancelled";
    const activeStream = settled ? undefined : streamingByMessage.get(message.messageId);
    return {
      id: message.messageId,
      role: message.role,
      text: activeStream?.text || message.text,
      parts: activeStream?.parts.length ? activeStream.parts : message.parts,
      status: activeStream ? "streaming" : message.status === "queued" ? "pending" : message.status,
    };
  });
}

function conversationSyncState(
  workspaceStatus: "syncing" | "current" | "offline" | "error",
  activeOutbox: ConversationWorkspaceClientSnapshot["outbox"],
): ConversationSyncState | undefined {
  if (workspaceStatus === "offline") return "offline";
  if (workspaceStatus === "error") return "error";
  if (workspaceStatus === "syncing") return "syncing";
  if (activeOutbox.some((record) => record.state === "failed" && record.retryable === false)) return "error";
  if (activeOutbox.length > 0) return "syncing";
  return "current";
}

function conversationWorkspaceNotice(
  workspace: ConversationWorkspaceClientSnapshot | undefined,
  workspaceStatus: "syncing" | "current" | "offline" | "error",
  actionError: string,
  activeOutbox: ConversationWorkspaceClientSnapshot["outbox"],
): {
  state: ConversationNoticeState;
  title?: string;
  description?: string;
} | undefined {
  const rejectedDelivery = activeOutbox.some((record) => record.state === "failed" && record.retryable === false);
  const latestError = workspace?.errors.at(-1);
  const hasError = Boolean(actionError || rejectedDelivery || (workspaceStatus === "error" && latestError));
  const errorCode = latestError?.code;
  if (workspaceStatus === "error" && errorCode === "conflict") {
    return {
      state: "conflict",
      description:
        "This conversation changed on another device. Refresh it and try the change again.",
    };
  }
  if (
    workspaceStatus === "error" && (errorCode === "cursor_gap"
    || errorCode === "snapshot_required"
    || errorCode === "subscription_reset_required")
  ) {
    return {
      state: "reset",
      description:
        "Conversation history changed and must be refreshed before this action can be retried.",
    };
  }
  if (workspaceStatus === "offline" && !rejectedDelivery) {
    return activeOutbox.length ? { state: "queued" } : undefined;
  }
  if (workspaceStatus === "error" || hasError) {
    return {
      state: "failure",
      title: rejectedDelivery ? "Your computer didn’t accept a change" : "Conversation sync needs attention",
      description: rejectedDelivery
        ? "The change is still stored on this device. Refresh the conversation before retrying."
        : "The conversation operation failed. Refresh the conversation and try again.",
    };
  }
  if (workspaceStatus === "syncing") return { state: "syncing" };
  if (activeOutbox.some((record) => record.state !== "failed" || record.retryable !== false)) return { state: "queued" };
  return undefined;
}

type MobileWorkspaceAction = "save_draft" | "load" | "load_history" | "send";

const MOBILE_WORKSPACE_ACTION_FAILURES: Record<MobileWorkspaceAction, string> = {
  save_draft:
    "The draft could not be saved on this device. Free storage and try again.",
  load:
    "The conversation could not be loaded. Reconnect to your computer and try again.",
  load_history:
    "Older conversation history could not be loaded. Check that your computer is on, then try again.",
  send:
    "The message could not be queued. Check that your computer is on, then try again.",
};

function mobileWorkspaceActionFailure(
  action: MobileWorkspaceAction,
  error: unknown,
): string {
  // Never reflect native, transport, or host exception text into the WebView.
  void error;
  return MOBILE_WORKSPACE_ACTION_FAILURES[action];
}

function readStoredVoice(): KittenVoice | undefined {
  const value = readStoredText("assistant.tts.voice");
  return KITTEN_TTS_MODEL.voices.find((voice) => voice === value);
}

function readStoredNumber(key: string, fallback: number): number {
  const stored = readStoredText(key);
  if (stored === null) return fallback;
  const value = Number(stored);
  return Number.isFinite(value) ? value : fallback;
}

function readStoredText(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStoredText(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Preferences are best-effort; model files remain in the verified cache.
  }
}

function formatMobileBytes(bytes: number | undefined): string | undefined {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function mobileLocalAutoStatusLabel(runtime: DeviceLocalRuntimeProjection): string {
  if (runtime.running && runtime.autoStatus === "ready") return "Ready";
  if (runtime.running) return "Running";
  switch (runtime.autoStatus) {
    case "ready":
      return "Ready";
    case "eligible":
      return "Not running";
    case "installing":
      return "Setting up";
    case "stale":
      return "Recheck recommended";
    case "no_candidate":
      return "No Auto fit";
    case "unsupported":
      return "Unsupported";
  }
}

/** What the host's local engines can answer with now. A model is named only when the host says it is the chat model. */
function readyLocalModels(catalog: DeviceModelCatalog): string | undefined {
  const ready = catalog.connections.filter(connection => connection.kind === "local" && connection.configured)
    .flatMap(connection => connection.models.filter(entry => entry.ready)
      .map(entry => ({ connectionId: connection.connectionId, model: entry.model, engine: connection.name })));
  if (!ready.length) return undefined;
  const chat = catalog.defaultChatModel;
  const serving = ready.find(entry => entry.model === chat?.model && entry.connectionId === chat.connectionId);
  return serving ? `Model: ${serving.model} · Engine: ${serving.engine}`
    : `${ready.length} local model${ready.length === 1 ? "" : "s"} ready`;
}

function localInferenceSummary(
  hostDeviceId: string | undefined,
  hostName: string | undefined,
  online: boolean,
  busy: boolean,
  catalog: DeviceModelCatalog | undefined,
  error: string | undefined,
): { badge: string; detail: string; meta?: string } {
  if (!hostDeviceId) {
    return {
      badge: "Not paired",
      detail: "Connect to a Hermes host to view local inference readiness. No local model runtime is installed on this device.",
    };
  }
  if (!online) {
    return {
      badge: "Host offline",
      detail: `${hostName ?? hostDeviceId} is offline. Reconnect your selected host to check local inference readiness. No local model runtime is installed on this device.`,
    };
  }
  if (busy && !catalog) {
    return {
      badge: "Checking…",
      detail: `Reading local inference status from ${hostName ?? hostDeviceId}…`,
    };
  }
  if (!catalog) {
    return {
      badge: "Unavailable",
      detail: error ?? `Could not check local inference status on ${hostName ?? hostDeviceId}.`,
    };
  }
  const runtime = catalog.localRuntime;
  // The runtime report covers only the engine Hermes manages. Another engine, such
  // as Ollama, can be the one that answers.
  const readyModels = runtime?.running ? undefined : readyLocalModels(catalog);
  if (readyModels) {
    return {
      badge: "Ready",
      detail: `Runs on ${hostName ?? hostDeviceId}. No local model runtime is installed on this device.`,
      meta: readyModels,
    };
  }
  if (!runtime) {
    return {
      badge: "Unsupported",
      detail: `${hostName ?? hostDeviceId} does not report managed local inference status yet. Update Avatar on that host.`,
    };
  }
  if (!runtime.supported || runtime.autoStatus === "unsupported") {
    return {
      badge: "Unsupported",
      detail: runtime.reason ?? `${hostName ?? hostDeviceId} does not support Hermes-managed local inference.`,
    };
  }
  const ram = formatMobileBytes(runtime.totalRamBytes);
  const freeRam = formatMobileBytes(runtime.availableRamBytes);
  const vram = formatMobileBytes(runtime.totalVramBytes);
  const metaParts = [
    `Mode: ${runtime.mode === "auto" ? "Auto" : "Manual"}`,
    runtime.activeModelId ? `Model: ${runtime.activeModelId}` : undefined,
    runtime.backend ? `Backend: ${runtime.backend.toUpperCase()}${runtime.engineTag ? ` (${runtime.engineTag})` : ""}` : undefined,
    runtime.accelerator ?? undefined,
    ram ? `RAM ${freeRam ? `${freeRam} free / ` : ""}${ram}` : undefined,
    vram ? `VRAM ${vram}` : undefined,
  ].filter(Boolean);
  return {
    badge: mobileLocalAutoStatusLabel(runtime),
    detail: runtime.reason
      ? `${runtime.reason} Runs on ${hostName ?? hostDeviceId}; nothing is installed on this device.`
      : `Runs on ${hostName ?? hostDeviceId}. No local model runtime is installed on this device.`,
    meta: metaParts.join(" · "),
  };
}
