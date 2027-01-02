import { staleTaskKey } from "./staleTask.js";
import { emitTo, listen } from "@tauri-apps/api/event";
import { conversationMessageOrdinalSchema } from "@assistant/core/conversation";
import { ensureHostVoice, renderHostMessageSpeech } from "./nativeTts.js";
import { streamHostCallSpeech } from "./callSpeechStream.js";
import { findCancellableConversationRun } from "@assistant/core/presentation";
import { nativeTtsPlayback, warmInstalledVoice, readSpeechPreferences, setSpeechAutoResponse, subscribeSpeechPreferences } from "./nativeTts.js";
import { PersonalityReview } from "./settings/PersonalityReview.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { MainThreadOnly } from "./components/WorkerLinks.js";
import { AvatarChatLayout } from "./components/AvatarChatLayout.js";
import { WorkerStage } from "./components/WorkerThread.js";
import { getChatDiagnosticsPreference, subscribeChatDiagnostics } from "./appearance.js";
import { collectWorkers } from "./components/workerThreads.js";
import { DesktopNavigationShell, type DesktopNavigationView } from "./components/DesktopNavigationShell.js";
import { PersonalitySettings } from "./components/PersonalitySettings.js";
import { AgentApprovalSettings } from "./components/AgentApprovalSettings.js";
import { DesktopSettingsPage } from "./components/DesktopSettingsPage.js";
import { DeveloperApiSettings } from "./components/DeveloperApiSettings.js";
import { AvatarModeSettings } from "./components/AvatarModeSettings.js";
import { BackgroundExtrasSettings } from "./components/BackgroundExtrasSettings.js";
import { useSharedCloudProviders } from "./settings/sharedCloudProviders.js";
import { ModelConfigsSettings } from "./settings/ModelConfigsSettings.js";
import { applyModelRoute, ModelRouteUnavailableError, resolveModelRoute, saveProfileModel, type RouteMemory } from "./settings/applyModelRoute.js";
import { avatarLlamaStatus } from "./settings/avatarLlamaSetup.js";
import { managedStrataStatus, prepareLocalRoute } from "./settings/strataSetup.js";
import { DesktopProfilesSettings } from "./settings/DesktopProfilesSettings.js";
import { materializeProfileTemplates } from "./settings/materializeProfileTemplates.js";
import { migrateProfileTemplates } from "./settings/migrateProfileTemplates.js";
import { refillEmptyDefault, seedBuiltinModelConfigs } from "./settings/builtinModelConfigs.js";
import { backgroundProfileJobs } from "./settings/backgroundProfiles.js";
import { autoLocalModel } from "./settings/deviceMemoryPlan.js";
import { backgroundExtras, DEFAULT_PROFILE_TEMPLATES, seedDefaultProfiles } from "./settings/defaultProfileTemplates.js";
import { followAvatarMode } from "./settings/avatarCharacter.js";
import { createLocalDeviceRuntimeClient, createRemoteDeviceRuntimeClient } from "./settings/deviceRuntimeClient.js";
import { createDeviceRuntimeHost } from "./settings/deviceRuntimeHost.js";
import { ThisComputerSettings } from "./settings/ThisComputerSettings.js";
import { detectLocalEngines } from "./localEngineProbe.js";
import { deviceSettingsSnapshot, resolveLocalModel, type DeviceView } from "./settings/deviceSettingsSnapshot.js";
import { curatedChatEntries, localRouteMemory } from "./settings/routeMemory.js";
import { currentRoute, routeKey } from "./settings/routeState.js";
import { modelInventoryDeviceIds, SettingsDeviceSelector, settingsDeviceChoices } from "./settings/SettingsDeviceSelector.js";
import { applyProfilePreferences, createNativeProfileOps, type ProfileOps } from "./settings/profilesClient.js";
import { queueProfileWrite } from "./settings/profileWriteQueue.js";
import { NativeVoiceControls } from "./components/NativeVoiceControls.js";
import { createNativeVoiceSession } from "./nativeVoiceSession.js";
import { createTypedTurnPreparation } from "./typedTurnPreparation.js";
import { createDesktopCallSpeech } from "./desktopCallSpeech.js";
import callPcmWorklet from "../../../packages/core/src/speech/callPcmWorklet.js?url&no-inline";
import { reportCallSpeech, subscribeVoiceLevel } from "./voiceLevel.js";
import { createRemoteMotions } from "./remoteMotion.js";
import { createCharacterPresence, type CharacterPresence } from "./characterPresence.js";
import { LocalVoiceSettings } from "./components/LocalVoiceSettings.js";
import { OverlaySettings } from "./components/OverlaySettings.js";
import { ProviderPages } from "./settings/ProviderPages.js";
import { ProvidersSettings } from "./settings/ProvidersSettings.js";
import { OnboardingWalkthrough } from "./components/OnboardingWalkthrough.js";
import { useOnboarding } from "./onboarding/useOnboarding.js";
import { setupVisibilityEvent } from "./useNativeSetup.js";
import { DEFAULT_MAX_VRAM_PERCENT } from "@assistant/core/harness-fleet";
import { motion, useReducedMotion } from "framer-motion";
import { accountDeviceNotice, HostUpdatesSettings, AssistantCallPanel, ChatDiagnosticsBar, reachableDeviceIds, resolveChatDiagnostics, useAccountDeviceLedger, useForgottenDevices, useModelConfigs, useProfileTemplates } from "@assistant/ui";
import { lastAccountEntitlementDenial, subscribeAccountEntitlementDenial } from "@assistant/core/auth";
import { getAvatarMode, nativeAppMaintenance, setCharacterHere } from "./tauriBridge.js";
import * as tauriBridge from "./tauriBridge.js";
import { serveCtlUi, type CtlUiHost, type CtlUiRequest } from "./ctlUiHost.js";
import { ensureBundledRuntimeUpdates } from "./bundledRuntimeUpdates.js";

import { Check, Pencil, Search, Trash2 } from "lucide-react";
import {
  ConversationStateNotice,
  Toaster,
  type ConversationNoticeState,
} from "@assistant/ui";
import {
  AlertDialog, AlertDialogPopup, Badge, Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle,
  Field, Input, Notice, SettingsPage, SettingsRow, SettingsSection, Spinner, StatusText, Textarea, ToggleField,
} from "./design/index.js";
import { createPresentationPromptReadinessSource, projectDesktopPromptReadiness, withDesktopPromptReadiness, createDesktopPersonaPresentation, createDesktopPresentationNavigation, type DesktopPresentationContext } from "./assistantPresentation.js";
import { observeAccountMetadata, observeDeviceCapabilities, ownerStartupFailure, type DesktopOwnerObserver } from "./ownerObservation.js";
import type { AssistantOpenRtcSession } from "@assistant/core/auth";
import { authorizeAccountCapability, hostedAccountPlatform, releaseAccountAutomation, reserveAccountAutomation, setAccountDeviceProfile } from "@assistant/core/auth";
import {
  type BrowserMeshSnapshot,
  openRtcStartupFailureMessage,
  openRtcStartupRetryable,
  openRtcStartupRetryAllowedAtMs,
} from "@assistant/core/browser";
import {
  type DeviceSigningIdentity,
  type PairedDeviceRecord,
  type ConversationWireMessage,
  KITTEN_TTS_MODEL,
  BrowserCallAudio,
  LocalTtsEngine,
  ResponseSpeech,
  type KittenVoice,
  type LocalTtsState,
  type TtsModelId,
} from "@assistant/core/browser";
import type {
  ApprovalChoice,
  AssistantDeviceCapabilities,
  ConversationWorkspaceClientSnapshot,
  ConversationWorkspaceDiagnostics,
  MemoryControlRequest,
  MemoryProviderStatus,
  MemoryRecordSummary,
  ModelConfigEntry,
} from "@assistant/core/conversation";
import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  DEFAULT_AGENT_ID,
  assistantDeviceCapabilitiesSchema,
  conversationBusy,
  conversationDiagnosticsFailureMessage,
  isAgentScreenFrameVisible,
  mainThreadId,
  parseConversationWorkspaceDiagnostics,
  openApproval,
  recordedApprovalChoice,
  serializeConversationWorkspaceDiagnostics,
  transcriptMessages,
  visibleConversationMessages,
  withLiveReplies,
  type CallFloor,
} from "@assistant/core/conversation";
import { invoke } from "@tauri-apps/api/core";
import {
  addLlmSetupLog,
  addStreamingAssistantMessage,
  appendStreamingAssistantText,
  finishStreamingAssistantMessage,
  addSystemMessage,
  addUserMessage,
  desktopModelCatalog,
  initialDesktopUiState,
  projectDesktopUiFromMesh,
  type DesktopUiState,
} from "./uiState.js";
import { hasActiveFabricTool } from "./fabricApprovalWatch.js";
import {
  emitE2eEvent,
  isE2eEnabled,
} from "./e2e.js";
import { retryUntilReady } from "./retryUntilReady.js";
import { createDesktopMeshHostFromEnv, desktopDisplayName, type DesktopMeshHost, type DesktopMeshConnectionPolicy, type DesktopMeshHostOptions } from "./meshHost.js";
import {
  HermesHarnessCommandExecutor,
  HermesJobMigrationCoordinator,
  harnessHostUnavailableOutcome,
  RemoteHermesManagementAdapter,
  type HermesFeatureStatus,
  type HermesManagementAdapter,
  type HermesLocalModelStatus,
  type HermesModelsCommand,
  type HermesModelsResult,
  type HermesProfileSummary,
} from "@assistant/adapters/browser";
import {
  EMPTY_HARNESS_FLEET_PROJECTION,
  HarnessRpcClient,
  createHarnessId,
  createHarnessCommandRejection,
  HarnessCommandRejectedError,
  harnessEventEnvelopeSchema,
  harnessDescriptorSchema,
  hermesJobHasNonPromptSource,
  hermesJobSchema,
  jobMigrationSchema,
  normalizeHarnessJson,
  roleExecuteResultSchema,
  reduceHarnessFleetEvent,
  type HarnessEventEnvelope,
  type HarnessDescriptor,
  type HarnessFleetProjection,
  type HarnessWireMessage,
  type HermesJob,
  type JobMigration,
} from "@assistant/core/harness-fleet";
import {
  getHermesStatus,
  chooseNativeHermesWorkspace,
  clearNativeHermesWorkspace,
  createTauriHermesManagementAdapter,
  getNativeConversationWorkspaceDiagnostics,
  getNativeFabricStatus,
  getNativeHermesWorkspace,
  controlHermesGateway,
  probeHermesGateway,
  getOllamaStatus,
  getAssistantSetupStatus,
  prepareAssistantSetup,
  subscribeAssistantSetup,
  subscribeComponentDownload,
  type NativeComponentDownload,
  startOllama,
  type NativeSetupStatus,
  decideNativeFabricApproval,
  installHermes,
  installOllama,
  pullOllamaModel,
  subscribeHermesProgress,
  subscribeHermesGatewayEvents,
  subscribeOllamaProgress,
  type NativeHermesProgress,
  type NativeFabricStatus,
  type NativeOllamaProgress,
  TauriHermesHarnessAdapter,
  getNativePairedConversationDevice,
  listNativePairedConversationDevices,
  listNativeFabricPendingApprovals,
  listNativeSelfConfigApprovals,
  decideNativeSelfConfigApproval,
  loadNativeDesktopDeviceId,
  loadNativeDesktopComputerName,
  loadNativePairingIdentity,
  pairNativeConversationDevice,
  removeNativeConversationDevice,
  revokeNativeConversationDevice,
  restoreNativeConversationDevice,
  retryNativeConversationWritableStorage,
  storeNativePairingIdentity,
  invokeNativeHistoryReplica,
  prepareVramCappedOllamaModel,
  vramBudget,
} from "./tauriBridge.js";
import {
  createDesktopHistoryReplication, type DesktopHistoryReplication,
} from "./replicatedHistory/desktopHistoryReplication.js";
import { useReplicatedTranscript } from "./replicatedHistory/useReplicatedTranscript.js";
import { AppShell } from "./components/AppShell.js";
import { assistantDisplayStatus } from "./components/HarnessStatus.js";
import {
  ConversationPanel,
  type ConversationPanelMessage,
} from "./components/ConversationPanel.js";
import { PromptComposer } from "./components/PromptComposer.js";
import { assignLocalModelPurpose, loadCloudModelCandidates, loadLocalModelCatalog } from "./localModelCatalog.js";
import { loadProfileRouting } from "./profileRouting.js";
import IceCreamHarness from "@assistant/beautiful-ui/site/IceCreamHarness";
import { latestReplyDiagnostics } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { toBeautifulMessage, type ReplicatedMessageLike } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { AssistantChatStage } from "@assistant/beautiful-ui/site/AssistantChatStage";
import { DockedApprovalPrompt } from "@assistant/beautiful-ui/site/BeautifulApprovalPrompt";
import { findLatestPendingApprovalPrompt } from "@assistant/beautiful-ui/site/parseApprovalPrompt";
import { ApprovalCenter, type PendingApproval } from "./components/ApprovalCenter.js";
import { SELF_CONFIG_APPROVAL_PREFIX, heldSelfConfigApprovals, selfConfigApproval } from "./selfConfigApprovals.js";
import {
  canonicalJwk,
  desktopsToEnroll,
  admitUserScopedDevice,
  loadOrCreateHostDeviceIdentity,
  refreshPairingEpochs,
  rejectUserScopedDeviceEnrollment,
} from "./deviceEnrollmentHost.js";
import { createAssistantConversationAssembly, type AssistantConversationAssembly } from "./assistantConversationAssembly.js";
import { DiscordSettings } from "./components/DiscordSettings.js";
import { createHermesVoiceProjection } from "./hermesVoiceProjection.js";
import type { AssistantPresentation } from "@assistant/core/presentation";
import type { ConversationHostService, ConversationStreamProjection } from "./conversationHostService.js";
import type { ConversationWorkspaceHostProtocol } from "./conversationWorkspaceHostProtocol.js";
import { localVoiceError, VoiceCallFailure, voiceCallFailureFromNative } from "./voiceCallFailure.js";
import { NativeExecutorStore } from "./nativeExecutorStore.js";
import { DesktopFileActions } from "./fileActions.js";
import { createDesktopDeviceFiles, enrolledFileDevices } from "./deviceFiles.js";
import { loadNativeToolResultImage, loadNativeReport, openNativeReport, isTauriEnvironment } from "./tauriBridge.js";
import { primaryProviderRecovery, providerRecoveryMessage } from "./providerRecovery.js";
import type { DesktopConversationWorkspaceController } from "./desktopConversationWorkspaceController.js";
import { ConversationDiagnosticsPanel } from "./components/ConversationDiagnosticsPanel.js";
import { DevicesDialog, useDeviceConnectionToasts } from "./components/DeviceConnectivity.js";
import { deriveDeviceConnectivity } from "./deviceConnectivity.js";
import { useLiveReplyDiagnostics } from "./liveReplyDiagnostics.js";
import { EnrolledDevices } from "./components/EnrolledDevices.js";
import { workspaceMutationNotice } from "./workspaceMutationNotice.js";
import { createDesktopHarnessFleetRepository } from "./nativeHarnessFleetRepository.js";
import { createConnectedDeviceRuntimePublisher, RemoteHarnessHostController } from "./remoteHarnessHostController.js";

const LOCAL_DESKTOP_DEVICE: DesktopUiState["devices"][number] = {
  id: "local-desktop",
  name: "This desktop",
  status: "online",
  capabilities: [],
};

const TEST_ONLY_AUTH_SESSION: AssistantOpenRtcSession = {
  account: { uid: "assistant-test-user", email: "test@example.com", displayName: "Test" },
  principalId: "assistant-test-user",
  auth: { getAssertion: async () => "assistant-test-assertion" },
};

const EMPTY_DESKTOP_MESH_SNAPSHOT: BrowserMeshSnapshot = {
  localDevice: {
    deviceId: LOCAL_DESKTOP_DEVICE.id,
    displayName: LOCAL_DESKTOP_DEVICE.name,
    platform: "browser",
    arch: "unknown",
    hostname: "desktop",
    trust: "paired",
    lastSeenAt: new Date(0).toISOString(),
    capabilities: LOCAL_DESKTOP_DEVICE.capabilities.map((id) => ({
      id,
      label: id,
      kind: id === "assistant.conversation.v1" ? "llm" : "client",
      permissions: ["read"],
      risk: "low",
      inputSchema: {},
      policy: "allow",
      source: "desktop",
      staleAfterMs: 120_000,
      observedAt: new Date(0).toISOString(),
    })),
  },
  connectedDevices: [],
  llmDevices: [],
};

const remoteMotions = createRemoteMotions();
const subscribeNoop = (): (() => void) => () => undefined;
const getEmptyDesktopMeshSnapshot = () => EMPTY_DESKTOP_MESH_SNAPSHOT;
// OpenRTC requires an avenue's close() to settle before it is activated again.
// Every desktop mesh host shares this installation's user-device avenue, so a
// replacement start waits for the previous host's stop. Without this, the old
// handle's presence.offline can land after the new handle's presence upsert
// and leave this host offline in every peer's roster.
let desktopMeshLifecycle: Promise<void> = Promise.resolve();
const EMPTY_DESKTOP_WORKSPACE: ConversationWorkspaceClientSnapshot = {
  conversations: [],
  projections: {},
  drafts: {},
  outbox: [],
  errors: [],
};

export interface DesktopAppProps {
  authSession?: AssistantOpenRtcSession | null;
  accountControl?: ReactNode;
  authActions?: { signIn(email: string, password: string): Promise<void>; signOut(): Promise<void> };
  /** Same-tree view of the initialized owner; extensions never start or stop it. */
  renderPresentation?: (presentation: AssistantPresentation, context: DesktopPresentationContext) => ReactNode;
  /** Separate frontend observer; does not render or own the runtime. */
  onPersonaPresentation?: (presentation: AssistantPresentation | null, context: DesktopPresentationContext) => void;
  /** Optional sanitized view of the existing account and device capability startup. */
  observeOwner?: DesktopOwnerObserver;
  /** Build-selected preparation boundary; baseline managed preparation remains the default. */
  runtimePreparation?: "existing_only" | "managed";
  /** Optional build-selected connection boundary, snapshotted for this owner lifetime. */
  meshConnectionPolicy?: DesktopMeshConnectionPolicy;
  /** Optional observation only; a derivative may unmount its own tree on unexpected contact. */
  observeMeshTransport?: DesktopMeshHostOptions["onControlPlaneTrace"];
}

export function DesktopApp({ authSession = testOnlyAuthSession(), accountControl, authActions, renderPresentation, onPersonaPresentation, observeOwner, runtimePreparation = "managed", meshConnectionPolicy, observeMeshTransport }: DesktopAppProps = {}) {
  const [ownerConnectionPolicy] = useState(() => meshConnectionPolicy
    ? structuredClone(meshConnectionPolicy) : undefined);
  const [runtimePreparationPolicy] = useState(runtimePreparation);
  const [runtimePreparationError, setRuntimePreparationError] = useState<string>();
  const [nativeSetup, setNativeSetup] = useState<NativeSetupStatus | null>(null);
  const [personalityRevision, setPersonalityRevision] = useState(0);
  const [componentDownload, setComponentDownload] = useState<NativeComponentDownload>();
  const [modelDownload, setModelDownload] = useState<NativeOllamaProgress>();
  const [primaryView, setPrimaryView] = useState<DesktopNavigationView>("chat");
  const modeSelectionRef = useRef(0);
  const pendingAssistantSelectionRef = useRef<number | undefined>(0);
  const [settingsSection, setSettingsSection] = useState<{id: string; revision: number}>();
  const [settingsDeviceId, setSettingsDeviceId] = useState<string>();
  const settingsDeviceCache = useRef(new Map<string, DeviceView>());
  const [providerRecoveryNotice, setProviderRecoveryNotice] = useState<string>();
  const openApprovalSettings = () => { setSettingsSection(current => ({id: "permissions", revision: (current?.revision ?? 0) + 1})); setPrimaryView("settings"); };
  const openModelAccountSettings = () => { setSettingsSection(current => ({id: "account", revision: (current?.revision ?? 0) + 1})); setPrimaryView("settings"); };
  const openProviderSettings = () => { setSettingsSection(current => ({id: "providers", revision: (current?.revision ?? 0) + 1})); setPrimaryView("settings"); };
  const openModelConfigSettings = () => { setSettingsSection(current => ({id: "models", revision: (current?.revision ?? 0) + 1})); setPrimaryView("settings"); };
  const assistantMode = primaryView === "chat";
  const reducedMotion = useReducedMotion();
  const [backgroundProfiles, setBackgroundProfiles] = useState<Record<string, { sourceConversationId: string; profileId: string }>>({});
  const [harnessFleet, setHarnessFleet] = useState<HarnessFleetProjection>(() => structuredClone(EMPTY_HARNESS_FLEET_PROJECTION));
  const [selectedHarnessId, setSelectedHarnessId] = useState<string>();
  const [harnessTasksBusy, setHarnessTasksBusy] = useState(false);
  const [harnessTasksError, setHarnessTasksError] = useState("");
  const [createHarnessTaskOpen, setCreateHarnessTaskOpen] = useState(false);
  const [editHarnessTask, setEditHarnessTask] = useState<{
    job: HermesJob;
    name: string;
    prompt: string;
    schedule: string;
  }>();
  const [deleteHarnessTask, setDeleteHarnessTask] = useState<HermesJob>();
  const [newHarnessTaskName, setNewHarnessTaskName] = useState("");
  const [newHarnessTaskPrompt, setNewHarnessTaskPrompt] = useState("");
  const [newHarnessTaskSchedule, setNewHarnessTaskSchedule] = useState("0 9 * * *");
  const [hermesFeatureStatuses, setHermesFeatureStatuses] = useState<HermesFeatureStatus[]>([]);
  const [wakeEvent, setWakeEvent] = useState<{ message?: string }>();
  const characterPresenceRef = useRef<CharacterPresence | undefined>(undefined);
  const [nativeVoice] = useState(() => createNativeVoiceSession({
    control: params => controlHermesGateway("voice.session", params),
    ensureConversation: () => {
      const controller = desktopWorkspaceControllerRef.current;
      if (!controller) throw new Error("Conversation storage is not ready.");
      return controller.ensureAssistantConversation({ select: false });
    },
    sendPrompt: (text, conversationId, { callId, remote }) => {
      if (remote) {
        const protocol = workspaceHostProtocolRef.current;
        if (!protocol) throw new Error("The call host is unavailable.");
        return protocol.submitVoiceTranscript(callId, text);
      }
      const controller = desktopWorkspaceControllerRef.current;
      if (!controller) throw new Error("Conversation storage is not ready.");
      characterPresenceRef.current?.used();
      return controller.sendPrompt(text, conversationId, callId);
    },
    onEnded: ({ callId, conversationId, durationMs }) => {
      void workspaceHostServiceRef.current?.recordVoiceCallEnd(conversationId, callId, durationMs)
        .catch(error => console.warn("[Assistant][voice-call] The call's length was not recorded.", String(error)));
    },
    stopPresentationSpeech: () => stopSpeaking(),
    createMicrophone: () => new BrowserCallAudio(callPcmWorklet),
    onFloor: floor => callSpeech.follow(floor),
    onSpeaking: conversationId => workspaceHostServiceRef.current?.prepareTurn(conversationId),
  }));
  const [prepareTypedTurn] = useState(() => createTypedTurnPreparation({
    keepModelReady: async () => isTauriEnvironment() ? invoke<boolean>("assistant_desktop_ollama_residency") : false,
    prepareTurn: conversationId => workspaceHostServiceRef.current?.prepareTurn(conversationId),
  }));
  const [callSpeech] = useState(() => createDesktopCallSpeech({
    stream: streamHostCallSpeech,
    render: renderHostMessageSpeech,
    playback: (enabled, detail) => { void nativeVoice.setPlaying(enabled, detail); },
    settings: () => ({ model: ttsSettingsRef.current.model === "pocket" ? "pocket" : "omnivoice", speed: ttsSettingsRef.current.speed }),
    onError: error => setTtsState({ phase: "error", message: error instanceof Error ? error.message : String(error) }),
  }));
  const nativeVoiceState = useSyncExternalStore(nativeVoice.subscribe, nativeVoice.getSnapshot);
  // A paired device plays its own call; only a call made here speaks here.
  const localCall = nativeVoiceState.active && !nativeVoiceState.remote;
  useEffect(() => { if (localCall) characterPresenceRef.current?.used(); }, [localCall]);
  useEffect(() => {
    if (!localCall) return;
    callSpeech.begin();
    return () => callSpeech.end();
  }, [localCall, callSpeech]);
  useEffect(() => { if (localCall && nativeVoiceState.speaker === false) callSpeech.silence(); }, [localCall, nativeVoiceState.speaker, callSpeech]);

  const wakeProfileRef = useRef<string | null>(null);
  const restoredWakeProfileRef = useRef<string | null>(null);
  const voiceCaptureRef = useRef<{ sessionId: string; conversationId: string | null } | null>(null);
  const [voiceProjection] = useState(() => createHermesVoiceProjection());
  const [hermesProfiles, setHermesProfiles] = useState<HermesProfileSummary[]>([]);
  const [companionEnabled, setCompanionEnabled] = useState(false);
  const [companionModel, setCompanionModel] = useState("gemma4:12b-it-qat");
  const [workerModel, setWorkerModel] = useState("gemma4:12b-it-qat");
  const [harnessSettingsBusy, setHarnessSettingsBusy] = useState(false);
  const [harnessSettingsError, setHarnessSettingsError] = useState("");

  const [computerUsePermissionsOpen, setComputerUsePermissionsOpen] = useState(false);
  const [computerUsePermissionsPhase, setComputerUsePermissionsPhase] = useState<"idle" | "requesting" | "waiting" | "ready" | "incomplete">("idle");
  const [computerUsePermissionsError, setComputerUsePermissionsError] = useState("");
  const [computerUsePermissionsHarnessId, setComputerUsePermissionsHarnessId] = useState<string>();
  const computerUsePermissionsFlowRef = useRef(0);
  const computerUsePermissionOffersRef = useRef<Set<string>>(new Set());
  useEffect(() => () => { computerUsePermissionsFlowRef.current += 1; }, []);
  const [harnessModelStatus, setHarnessModelStatus] = useState<{ harnessId: string; status: HermesLocalModelStatus }>();
  const [harnessModelBusy, setHarnessModelBusy] = useState(false);
  const [harnessModelError, setHarnessModelError] = useState("");
  const [hermesWorkspace, setHermesWorkspace] = useState<string | null>();
  const [hermesWorkspaceBusy, setHermesWorkspaceBusy] = useState(false);
  const [hermesWorkspaceError, setHermesWorkspaceError] = useState("");
  const [profileDetailsOpen, setProfileDetailsOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void getNativeHermesWorkspace().then((path) => {
      if (!cancelled) setHermesWorkspace(path);
    }).catch((error) => {
      if (!cancelled) setHermesWorkspaceError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, []);
  const [state, setState] = useState<DesktopUiState>({
    ...initialDesktopUiState,
    selectedModel: readStoredText("assistant.llm.model") || initialDesktopUiState.selectedModel,
    devices: [LOCAL_DESKTOP_DEVICE],
  });
  const [pendingPromptCount, setPendingPromptCount] = useState(0);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [selfConfigApprovals, setSelfConfigApprovals] = useState<PendingApproval[]>([]);
  const [dismissedApprovalPromptIds, setDismissedApprovalPromptIds] = useState<ReadonlySet<string>>(() => new Set());
  const [fabricStatus, setFabricStatus] = useState<NativeFabricStatus | null>(null);
  const [hostPairingReady, setHostPairingReady] = useState(false);
  // This desktop answers Hermes management requests once its handler and executors are ready.
  const [harnessHandlerReady, setHarnessHandlerReady] = useState(false);
  const [meshStarted, setMeshStarted] = useState(false);
  const [meshStartFailed, setMeshStartFailed] = useState(false);
  const [meshObservationStartup, setMeshObservationStartup] = useState<{ host: DesktopMeshHost; state: "starting" | "started" | "failed"; failure: ReturnType<typeof ownerStartupFailure> | null } | null>(null);
  const [meshObservationOwner, setMeshObservationOwner] = useState<{ host: DesktopMeshHost | null; principalId: string | undefined } | null>(null);
  const [meshStartupDiagnostic, setMeshStartupDiagnostic] = useState("");
  const [meshStartRetryableBase, setMeshStartRetryableBase] = useState(true);
  const [meshRetryAllowedAtMs, setMeshRetryAllowedAtMs] = useState<number | null>(null);
  const [meshRetryClockMs, setMeshRetryClockMs] = useState(() => Date.now());
  const meshStartRetryable = meshStartRetryableBase
    && (meshRetryAllowedAtMs == null || meshRetryClockMs >= meshRetryAllowedAtMs);
  const [pairedDevices, setPairedDevices] = useState<PairedDeviceRecord[]>([]);
  const [desktopWorkspace, setDesktopWorkspace] =
    useState<ConversationWorkspaceClientSnapshot>(EMPTY_DESKTOP_WORKSPACE);
  const [desktopWorkspaceReady, setDesktopWorkspaceReady] = useState(false);
  const [openedWorkerThreadId, setOpenedWorkerThreadId] = useState<string>();
  useEffect(() => {
    if (state.hermesStatus === "ready" && desktopWorkspaceReady) void nativeVoice.refresh().catch(() => undefined);
  }, [state.hermesStatus, desktopWorkspaceReady, nativeVoice]);

  const [desktopWorkspaceNotice, setDesktopWorkspaceNotice] = useState<{
    state: ConversationNoticeState;
    description: string;
  }>();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [conversationDiagnostics, setConversationDiagnostics] =
    useState<ConversationWorkspaceDiagnostics>();
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsExporting, setDiagnosticsExporting] = useState(false);
  const [diagnosticsRecovering, setDiagnosticsRecovering] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState("");
  const [assistantSetupError, setAssistantSetupError] = useState(false);
  const enrolledInputs = useRef(new Set<string>());
  enrolledInputs.current = new Set(pairedDevices.filter(p => !p.revokedAt).map(p => p.deviceId));
  const lastInteraction = useRef(Date.now());
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const mark = () => {
      lastInteraction.current = Date.now();
      for (const id of enrolledInputs.current) runtimeMeshRef.current?.signalActivity(id);
      void invoke("assistant_desktop_activity_mark", { source: "chat" }).catch(() => {});
    };
    const events = ["pointerdown", "keydown", "input", "wheel"];
    events.forEach(event => window.addEventListener(event, mark, true));
    return () => events.forEach(event => window.removeEventListener(event, mark, true));
  }, []);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryStatus, setMemoryStatus] = useState<MemoryProviderStatus>();
  const [memoryRecords, setMemoryRecords] = useState<MemoryRecordSummary[]>([]);
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string>();
  const [memoryEditingId, setMemoryEditingId] = useState<string>();
  const [memoryCorrection, setMemoryCorrection] = useState("");
  const [memoryForgetId, setMemoryForgetId] = useState<string>();
  const [ttsVoice, setTtsVoice] = useState<KittenVoice>(() =>
    readStoredVoice("assistant.tts.voice") ?? "Jasper"
  );
  const [ttsModel, setTtsModel] = useState<TtsModelId>(() =>
    readStoredTtsModel("assistant.tts.model")
  );
  const ttsModelRef = useRef(ttsModel);
  ttsModelRef.current = ttsModel;
  const [ttsSpeed, setTtsSpeed] = useState(() =>
    readStoredNumber("assistant.tts.speed", 1)
  );
  const [ttsAutoRead, setTtsAutoRead] = useState(() =>
    true
  );
  const [ttsState, setTtsState] = useState<LocalTtsState>({
    phase: "idle",
    message: "Local speech playback is off.",
  });
  const [speakingMessageId, setSpeakingMessageId] = useState<string>();
  const [hermesScreenFrame, setHermesScreenFrame] = useState<{
    conversationId: string;
    runId: string;
    captureId: string;
    dataUrl: string;
  }>();
  const [localDeviceId, setLocalDeviceId] = useState<string>();
  const [localComputerName, setLocalComputerName] = useState<string>();
  const [meshHost, setMeshHost] = useState<DesktopMeshHost | null>(null);
  // Bumped only by a user Retry: rebuilding the host is OpenRTC's explicit
  // capability re-activation, which re-arms a parked coordination owner.
  const [meshActivation, setMeshActivation] = useState(0);
  const [devicesDialogOpen, setDevicesDialogOpen] = useState(false);
  /** Routes this computer chose for its open runs, so diagnostics name the device before the first token. */
  const [liveRunRoutes, setLiveRunRoutes] = useState<Record<string, string>>({});
  const [deviceRetrying, setDeviceRetrying] = useState(false);
  const meshSnapshot = useSyncExternalStore(
    meshHost?.subscribe ?? subscribeNoop,
    meshHost?.getSnapshot ?? getEmptyDesktopMeshSnapshot,
    meshHost?.getSnapshot ?? getEmptyDesktopMeshSnapshot,
  );
  const [forgottenDevices, rememberForgottenDevices] = useForgottenDevices(meshSnapshot);
  const localDisplayName = desktopDisplayName(import.meta.env.VITE_OPENRTC_DEVICE_NAME || meshSnapshot.localDevice.displayName, localComputerName);
  setAccountDeviceProfile({ name: localDisplayName, platform: hostedAccountPlatform() });
  const settingsDevices = settingsDeviceChoices({
    localDeviceId: localDeviceId ?? meshSnapshot.localDevice.deviceId,
    localName: localDisplayName,
    account: meshSnapshot.accountDevices,
    connected: meshSnapshot.connectedDevices,
  });
  const localDisplayNameRef = useRef(localDisplayName);
  localDisplayNameRef.current = localDisplayName;
  const settingsDevicesRef = useRef(settingsDevices);
  settingsDevicesRef.current = settingsDevices;
  const selectedSettingsDevice = settingsDevices.find((device) => device.id === (settingsDeviceId ?? localDeviceId ?? meshSnapshot.localDevice.deviceId)) ?? settingsDevices[0]!;
  async function loadSettingsDevice(deviceId: string): Promise<DeviceView> {
    const controller = remoteHarnessHostControllerRef.current;
    if (!controller) throw new Error("The remote device is not ready.");
    return controller.deviceSettings(deviceId);
  }
  const meshHostRef = useRef<DesktopMeshHost | null>(meshHost);
  const e2ePrepareStartedRef = useRef(false);
  const e2eHermesPrepareStartedRef = useRef(false);
  const selectedModelRef = useRef(state.selectedModel);
  const ollamaStatusRequestRef = useRef(0);
  const hermesStatusRequestRef = useRef(0);
  const hermesReadyRef = useRef(false);
  const prepareModelTaskRef = useRef<{ targetModel: string; promise: Promise<void> } | null>(null);
  const modelSelectionTaskRef = useRef<Promise<void>>(Promise.resolve());
  const prepareHermesTaskRef = useRef<Promise<void> | null>(null);
  const hermesAutoUpdateRef = useRef<Promise<void> | null>(null);
  const pendingPrepareModelRef = useRef<string | null>(null);
  const lastProgressLogRef = useRef<string | null>(null);
  const harnessRef = useRef<TauriHermesHarnessAdapter | undefined>(undefined);
  const modelStatusReadRef = useRef<{ harness: TauriHermesHarnessAdapter; result: Promise<HermesModelsResult> } | undefined>(undefined);
  const harnessCommandExecutorsRef = useRef(new Map<string, HermesHarnessCommandExecutor>());
  const harnessRpcClientRef = useRef<HarnessRpcClient | undefined>(undefined);
  const remoteHarnessHostControllerRef = useRef<RemoteHarnessHostController | undefined>(undefined);
  const remoteHarnessDiscoveryRef = useRef(new Set<string>());
  const jobMigrationCoordinatorRef = useRef<HermesJobMigrationCoordinator | undefined>(undefined);
  const hermesManagementRef = useRef<HermesManagementAdapter | undefined>(undefined);
  const readLocalDeviceViewRef = useRef<(voiceModel?: DeviceView["voiceModel"]) => Promise<DeviceView>>(async () => {
    throw new Error("This computer is not ready.");
  });
  readLocalDeviceViewRef.current = async (voiceModel) => {
    const management = hermesManagementRef.current;
    const [detected, catalog, budget, avatarLlama, strata] = await Promise.all([
      isTauriEnvironment() ? [] : detectLocalEngines().catch(() => []),
      management?.modelCatalog?.("default").catch(() => undefined),
      isTauriEnvironment() ? vramBudget().catch(() => null) : null,
      avatarLlamaStatus(),
      managedStrataStatus(),
    ]);
    // Installed models of the engines Avatar runs, served or not: a route to one loads it first.
    const engines = [
      ...detected,
      ...(strata?.models.length ? [{ kind: "strata" as const, name: "Strata", endpoint: "", models: strata.models.map(item => item.model) }] : []),
      ...(avatarLlama?.models.length ? [{ kind: "avatar-llama" as const, name: "Avatar llama.cpp", endpoint: "", models: avatarLlama.models.map(item => item.model) }] : []),
    ];
    const runtime = catalog?.localRuntime;
    const caps = assistantCapabilitiesRef.current;
    const view = deviceSettingsSnapshot({
      engines,
      catalog,
      ramBytes: runtime?.totalRamBytes ?? (caps?.ramGiB ? caps.ramGiB * 1024 ** 3 : undefined),
      vramBytes: runtime?.totalVramBytes,
      gpu: runtime?.accelerator ?? (caps?.gpu && caps.gpu !== "unknown" ? caps.gpu : null),
      memoryKind: runtime?.memoryKind,
      arch: caps?.arch,
      envelopes: runtime?.localModels,
      voiceModel: voiceModel ?? (ttsModelRef.current === "pocket" ? "pocket" : "omnivoice"),
      maxVramPercent: budget?.maxVramPercent ?? runtime?.maxVramPercent,
    });
    if (localDeviceId) settingsDeviceCache.current.set(localDeviceId, view);
    return view;
  };
  /** Free GPU memory, loaded models and reply speeds that pick each profile's model on this computer. */
  const readRouteMemoryRef = useRef<(view?: Promise<DeviceView>) => Promise<RouteMemory>>(undefined!);
  readRouteMemoryRef.current = async (view) => {
    const [deviceView, runtime] = await Promise.all([
      view ?? readLocalDeviceViewRef.current(),
      harnessRef.current?.manageModels?.({ operation: "local_runtime_status" }).catch(() => undefined),
    ]);
    return localRouteMemory({
      deviceId: localDeviceId ?? "",
      view: deviceView,
      ...(runtime?.status === "ok" ? { runtime: runtime as import("@assistant/adapters/browser").HermesLocalRuntimeStatusResult } : {}),
    });
  };
  /** What a chat runs here when the shared Default names only other computers. A computer that uses another one's models has none. */
  const readOwnChatModelRef = useRef<(view?: Promise<DeviceView>) => Promise<Extract<ModelConfigEntry, { kind: "local" }> | null>>(undefined!);
  readOwnChatModelRef.current = async (view) => {
    if (!localDeviceId || !isTauriEnvironment()) return null;
    if (await invoke<string | null>("assistant_desktop_inference_client", {})) return null;
    return autoLocalModel(localDeviceId, await (view ?? readLocalDeviceViewRef.current()), DEFAULT_PROFILE_TEMPLATES.map(template => template.templateId));
  };
  const [communicationsManagement, setCommunicationsManagement] = useState<HermesManagementAdapter>();
  const modelConfigHosts = modelInventoryDeviceIds(settingsDevices);
  const modelInventoryKey = JSON.stringify([
    localDeviceId, Boolean(communicationsManagement), hostPairingReady, state.hermesStatus,
    meshSnapshot.applicationRouteRevision, modelConfigHosts,
  ]);
  const harnessFleetRepositoryRef = useRef(createDesktopHarnessFleetRepository());
  const publishProfileChangeRef = useRef<(profileId: string) => Promise<void>>(undefined);
  const harnessAuthorityEpochRef = useRef<string | undefined>(undefined);
  const harnessSessionRef = useRef<string | null>(null);
  const activePromptRef = useRef<{ requestId: string; controller: AbortController } | null>(null);
  const hostDeviceIdentityRef = useRef<DeviceSigningIdentity | null>(null);
  const [deviceFiles] = useState(() => createDesktopDeviceFiles({ link: () => meshHostRef.current, identity: () => hostDeviceIdentityRef.current,
    paired: deviceId => getNativePairedConversationDevice(deviceId) }));
  const fileDevices = useMemo(() => enrolledFileDevices(meshSnapshot, pairedDevices), [meshSnapshot, pairedDevices]);
  const accountId = authSession?.account.uid ?? authSession?.principalId;
  const [assistantCapabilities, setAssistantCapabilities] = useState<AssistantDeviceCapabilities | null>(null);
  const assistantCapabilitiesRef = useRef(assistantCapabilities);
  assistantCapabilitiesRef.current = assistantCapabilities;
  const deviceConnectivity = useMemo(() => deriveDeviceConnectivity({
    phase: !meshHost ? "off" : meshStartFailed ? "failed" : meshStarted ? "started" : "starting",
    snapshot: meshSnapshot,
    localName: localDisplayName,
    pairedDevices,
    failure: meshStartupDiagnostic || undefined,
    retryable: meshStartRetryable,
  }), [meshHost, meshStartFailed, meshStarted, meshSnapshot, localDisplayName, pairedDevices, meshStartupDiagnostic, meshStartRetryable]);
  const deviceConnectivityRef = useRef(deviceConnectivity);
  deviceConnectivityRef.current = deviceConnectivity;
  useEffect(() => {
    if (meshRetryAllowedAtMs == null) return;
    const delay = meshRetryAllowedAtMs - Date.now();
    if (delay <= 0) {
      setMeshRetryClockMs(Date.now());
      return;
    }
    // Presentation only: re-enable the Retry control after OpenRTC's wait.
    // Never calls meshHost.start or bumps meshActivation.
    const timer = window.setTimeout(() => setMeshRetryClockMs(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [meshRetryAllowedAtMs]);
  const retryDeviceConnection = useCallback(async () => {
    if (deviceRetrying) return;
    if (meshRetryAllowedAtMs != null && Date.now() < meshRetryAllowedAtMs) return;
    setDeviceRetrying(true);
    try {
      // A running mesh is re-armed by OpenRTC's reconnect(), which keeps its own
      // wait and Retry-After. Only a start that was rejected outright (nothing
      // for OpenRTC to retry) is started again, and only from this button.
      if (meshHostRef.current && meshStarted) await meshHostRef.current.reconnect();
      else setMeshActivation(value => value + 1);
    } catch (error) {
      console.warn("[Assistant][Devices] Reconnect was not accepted", error instanceof Error ? error.message : String(error));
    } finally {
      setDeviceRetrying(false);
    }
  }, [deviceRetrying, meshRetryAllowedAtMs, meshStarted]);
  const openDevicesDialog = useCallback(() => setDevicesDialogOpen(true), []);
  useDeviceConnectionToasts(deviceConnectivity, { onRetry: () => void retryDeviceConnection(), onOpenDevices: openDevicesDialog });
  const executorStoreRef = useRef(new NativeExecutorStore());
  const workspaceHostServiceRef = useRef<ConversationHostService | null>(null);
  const workspaceHostProtocolRef = useRef<ConversationWorkspaceHostProtocol | null>(null);
  const [historyReplication, setHistoryReplication] = useState<DesktopHistoryReplication>();
  const runtimeReplicaRef = useRef(historyReplication);
  runtimeReplicaRef.current = historyReplication;
  const runtimeMeshRef = useRef(meshHost);
  runtimeMeshRef.current = meshHost;
  const [runtimeController, setRuntimeController] = useState<RemoteHarnessHostController>();
  const runtimeDeviceId = localDeviceId || meshSnapshot.localDevice.deviceId || "this-computer";
  const deviceRuntimeHost = useMemo(() => createDeviceRuntimeHost({
    deviceId: runtimeDeviceId,
    readDeviceView: () => readLocalDeviceViewRef.current(),
    setVoiceModel: model => {
      ttsModelRef.current = model;
      setTtsModel(model);
      setTtsSpeed(1);
    },
    allowPreparation: () => runtimePreparationPolicy !== "existing_only",
    manageModels: async command => {
      const harness = harnessRef.current;
      if (!harness) return { status: "unavailable", reason: "Hermes model management is unavailable." };
      return manageLocalModels(command);
    },
    replica: () => runtimeReplicaRef.current,
    committed: async () => { await workspaceHostProtocolRef.current?.replicaLocalCommitted(); },
    character: () => characterPresenceRef.current?.state(),
    publish: createConnectedDeviceRuntimePublisher({
      hostDeviceId: runtimeDeviceId,
      authorityEpoch: () => harnessAuthorityEpochRef.current,
      connectedDeviceIds: () => {
        const host = runtimeMeshRef.current;
        return host?.deviceId === runtimeDeviceId ? host.getSnapshot().connectedDevices.map(device => device.deviceId) : [];
      },
      enrolledDevices: async () => await listNativePairedConversationDevices() ?? [],
      send: async message => { await runtimeMeshRef.current?.sendHarnessMessage(message); },
    }),
  }), [runtimeDeviceId, runtimePreparationPolicy]);
  useEffect(() => deviceRuntimeHost.start(), [deviceRuntimeHost]);
  // The desktop character is on one of the person's computers at a time (`characterPresence.ts`).
  const [characterHomeId, setCharacterHomeId] = useState<string>();
  useEffect(() => {
    if (!isTauriEnvironment() || runtimeDeviceId === "this-computer") return;
    const presence = createCharacterPresence({
      deviceId: runtimeDeviceId,
      shown: async () => { const mode = await getAvatarMode(); return Boolean(mode?.enabled && mode.overlaySupported); },
      places: async () => (await runtimeReplicaRef.current?.store.deviceRuntimeStates())
        ?.map(({ deviceId, snapshot }) => ({ deviceId, character: snapshot.character })),
      connected: deviceId => runtimeMeshRef.current?.getSnapshot().connectedDevices.some(device => device.deviceId === deviceId) ?? false,
      publish: () => deviceRuntimeHost.characterChanged(),
      setHere: async here => { await setCharacterHere(here); },
    });
    characterPresenceRef.current = presence;
    let active = true;
    const stops = [presence.subscribe(() => setCharacterHomeId(presence.home()))];
    const register = (registration: Promise<() => void>) => void registration
      .then(stop => { if (active) stops.push(stop); else stop(); }).catch(() => undefined);
    register(listen<boolean>("assistant-character-working", event => presence.working(event.payload)));
    register(listen("assistant-character-wanted", () => presence.used()));
    presence.refresh();
    return () => {
      active = false;
      stops.forEach(stop => stop());
      presence.dispose();
      if (characterPresenceRef.current === presence) characterPresenceRef.current = undefined;
    };
  }, [runtimeDeviceId, deviceRuntimeHost]);
  useEffect(() => { characterPresenceRef.current?.refresh(); }, [runtimeDeviceId, meshSnapshot.connectedDevices, historyReplication]);
  useEffect(() => {
    let timer: number | undefined;
    const stop = historyReplication?.subscribe(() => {
      timer ??= window.setTimeout(() => { timer = undefined; characterPresenceRef.current?.refresh(); }, 100);
    });
    return () => { stop?.(); window.clearTimeout(timer); };
  }, [historyReplication]);
  useEffect(() => {
    deviceRuntimeHost.changed();
  }, [deviceRuntimeHost, historyReplication, state.hermesStatus, state.ollamaStatus, ttsModel]);

  const { id: runtimeTarget, local: runtimeIsLocal, online: runtimeOnline } = selectedSettingsDevice;
  const selectedRuntimeClient = useMemo(() => runtimeIsLocal
    ? createLocalDeviceRuntimeClient(runtimeDeviceId, deviceRuntimeHost)
    : createRemoteDeviceRuntimeClient({
      deviceId: runtimeTarget, online: runtimeOnline,
      controller: () => runtimeController,
      replica: historyReplication?.store, subscribeReplica: historyReplication?.subscribe,
    }), [runtimeIsLocal, runtimeDeviceId, deviceRuntimeHost, runtimeTarget, runtimeOnline, runtimeController, historyReplication]);
  const [onboardingRuntime, setOnboardingRuntime] = useState<import("@assistant/core/browser").DeviceRuntimeSnapshot | null>(null);
  useEffect(() => {
    let active = true;
    const stop = selectedRuntimeClient.subscribe(event => {
      if (event.kind === "snapshot" && active) setOnboardingRuntime(event.snapshot);
    });
    void selectedRuntimeClient.readSnapshot().then(snapshot => {
      if (active && snapshot) setOnboardingRuntime(snapshot);
    }).catch(() => undefined);
    return () => { active = false; stop(); };
  }, [selectedRuntimeClient]);

  // One API key per provider for the account, sealed to every signed-in device.
  // Hermes on each desktop is a projection of this list; extras are pruned on apply.
  const sharedProviderKeys = useSharedCloudProviders({
    replica: historyReplication?.store,
    subscribeReplica: historyReplication?.subscribe,
    replicaChanged: async () => { await workspaceHostProtocolRef.current?.replicaLocalCommitted(); },
    deviceId: localDeviceId,
    enabled: state.hermesStatus === "ready",
    loadIdentity: deviceId => loadNativePairingIdentity(deviceId),
    materialize: async (providerId, secret) => {
      const result = await harnessRef.current?.manageModels?.({
        operation: "connect", connectionId: providerId, apiKey: secret.apiKey,
        accountId: secret.accountId, gatewayId: secret.gatewayId, gatewayToken: secret.gatewayToken,
      });
      if (result?.status !== "ok") throw new Error(result?.reason ?? "Hermes could not save the provider key.");
    },
    disconnect: async providerId => { await harnessRef.current?.manageModels?.({ operation: "disconnect", connectionId: providerId }); },
    listConfiguredApiKeyIds: async () => {
      const result = await harnessRef.current?.manageModels?.({ operation: "status" });
      // API-key providers must match the replica. Unmanaged native custom
      // endpoints (agent-written Edge0/SSH tunnels) are never in the replica,
      // so they are always pruned when this list is reconciled.
      return (result?.connections ?? [])
        .filter(item => {
          if (!item.configured) return false;
          if (item.authentication === "api_key") return true;
          if (item.authentication !== "native") return false;
          return !(item.id === "strata" || item.id === "ollama" || item.id === "assistant-cloudflare"
            || item.id.startsWith("assistant-paired-"));
        })
        .map(item => item.id);
    },
  });
  // Built-in profiles exist on every install, before Hermes is ready.
  useEffect(() => {
    if (!historyReplication) return;
    void Promise.all([seedDefaultProfiles(historyReplication.store), seedBuiltinModelConfigs(historyReplication.store)]).then(results => {
      const changed = results.some(Boolean);
      if (changed) void workspaceHostProtocolRef.current?.replicaLocalCommitted().catch(() => undefined);
    }, error => console.warn("[Assistant][Profiles] Default profiles could not be seeded:", error instanceof Error ? error.message : error));
  }, [historyReplication]);
  // A Default without entries locks chat. A computer that uses another one's models never fills it with its own.
  useEffect(() => {
    if (!historyReplication || !localDeviceId || state.hermesStatus !== "ready" || !isTauriEnvironment()) return;
    void (async () => {
      if (await invoke<string | null>("assistant_desktop_inference_client", {})) return;
      const changed = await refillEmptyDefault(historyReplication.store, async () =>
        autoLocalModel(localDeviceId, await readLocalDeviceViewRef.current(), DEFAULT_PROFILE_TEMPLATES.map(template => template.templateId)));
      if (!changed) return;
      reconcileProfilesRef.current();
      await workspaceHostProtocolRef.current?.replicaLocalCommitted();
    })().catch(error => console.warn("[Assistant][Profiles] The empty Default could not be filled:", error instanceof Error ? error.message : error));
  }, [historyReplication, localDeviceId, state.hermesStatus]);
  // Profile edits made here are local replica changes, which notify no subscriber.
  const reconcileProfilesRef = useRef<() => void>(() => undefined);
  // Hermes refuses some profile writes while it is working. A finished run is when to apply them.
  const resumeProfilesRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!historyReplication || !communicationsManagement || state.hermesStatus !== "ready" || !localDeviceId) return;
    let stopped = false;
    let pending = false;
    let running = false;
    let forced = false;
    let failed = false;
    let lastTemplatesFingerprint: string | undefined;
    const reconcile = async (force = false) => {
      pending = true;
      forced ||= force;
      if (running) return;
      running = true;
      try {
        while (pending && !stopped) {
          pending = false;
          const full = forced;
          forced = false;
          const management = communicationsManagement;
          const owner = harnessRef.current;
          if (!management || !owner) return;
          if (!full && lastTemplatesFingerprint !== undefined) {
            const fingerprint = JSON.stringify([await historyReplication.store.profileTemplates(), await historyReplication.store.modelConfigs()]);
            if (stopped) return;
            if (fingerprint === lastTemplatesFingerprint) continue;
          }
          const profiles = await management.listProfiles();
          if (stopped) return;
          const ops = createNativeProfileOps(owner, management);
          const profileIds = profiles.map(profile => profile.profileId);
          await seedDefaultProfiles(historyReplication.store);
          await migrateProfileTemplates(historyReplication.store, profileIds, ops.read);
          let materializationError: unknown;
          try {
            await materializeProfileTemplates(historyReplication.store, ops, profileIds);
          } catch (error) {
            materializationError = error;
          }
          const templates = await historyReplication.store.profileTemplates();
          if (stopped) return;
          // Bot Mode deliveries run directly in Hermes, so apply the same saved
          // route used for human turns before a teammate can receive a message.
          let inventory: Promise<DeviceView> | undefined;
          let routeMemory: Promise<RouteMemory> | undefined;
          const canUseCloud = cloudModelAvailability();
          const routeFailures: string[] = [];
          const withoutLocalModel = new Set<string>();
          for (const row of templates) {
            if (row.kind !== "profile_template_put" || (row.template.spawnDeviceIds.length && !row.template.spawnDeviceIds.includes(localDeviceId))) continue;
            try {
              await applyProfilePreferences(owner, row.template);
              await applyModelRoute({
                store: historyReplication.store, conversationId: row.template.templateId,
                resolveLocal: async entry => entry.deviceId === localDeviceId
                  ? resolveLocalModel(await (inventory ??= readLocalDeviceViewRef.current()), entry.engine, entry.model) : undefined,
                memory: await (routeMemory ??= readRouteMemoryRef.current(inventory ??= readLocalDeviceViewRef.current())),
                ownModel: () => readOwnChatModelRef.current(inventory),
                canUseCloud,
                configure: async (profileId, entry) => { await prepareLocalRoute(entry); await saveProfileModel(management, profileId, entry); },
                capLocal: prepareVramCappedOllamaModel,
              });
            } catch (error) {
              // One profile's model must not keep the others, or the teammate routes, from syncing.
              const detail = `${row.template.templateId}: ${error instanceof Error ? error.message : String(error)}`;
              if (error instanceof ModelRouteUnavailableError && error.onlineOnly) withoutLocalModel.add(row.template.templateId);
              if (error instanceof ModelRouteUnavailableError) console.warn("[Assistant][Profiles] Model route unavailable:", detail);
              else routeFailures.push(detail);
            }
          }
          // Background profiles run as Hermes cron jobs on their owner. Native setup
          // reconciles each local job (and pauses one owned elsewhere or switched off).
          try {
            const present = (await management.listProfiles()).map(profile => profile.profileId);
            if (stopped) return;
            await invoke("assistant_desktop_background_profiles_apply", { jobs: backgroundProfileJobs(templates, localDeviceId, present, withoutLocalModel) });
          } catch (error) {
            routeFailures.push(`background profiles: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (materializationError) throw materializationError;
          if (routeFailures.length) throw new Error(`Some profile models could not be applied. ${routeFailures.join("; ")}`);
          lastTemplatesFingerprint = JSON.stringify([templates, await historyReplication.store.modelConfigs()]);
          failed = false;
        }
      } catch (error) {
        failed = true;
        lastTemplatesFingerprint = undefined;
        console.warn("[Assistant][Profiles] Materialization failed:", error instanceof Error ? error.message : error);
      } finally {
        running = false;
        // A change that arrived during a failed pass still gets its own pass.
        if (pending && !stopped) void reconcile();
      }
    };
    // Other programs take and release GPU memory, so each profile's model is
    // re-picked while this computer is idle. Only a changed pick touches Hermes,
    // and Hermes itself refuses a switch while that profile has a run going.
    const rerouteForMemory = async () => {
      const management = communicationsManagement;
      if (running || stopped || activePromptRef.current || !management) return;
      running = true;
      try {
        const inventory = readLocalDeviceViewRef.current();
        const memory = await readRouteMemoryRef.current(inventory);
        const canUseCloud = cloudModelAvailability();
        for (const row of await historyReplication.store.profileTemplates()) {
          if (stopped) return;
          if (row.kind !== "profile_template_put" || (row.template.spawnDeviceIds.length && !row.template.spawnDeviceIds.includes(localDeviceId))) continue;
          const input = {
            store: historyReplication.store, conversationId: row.template.templateId, memory, canUseCloud,
            ownModel: () => readOwnChatModelRef.current(inventory),
            resolveLocal: async (entry: Extract<ModelConfigEntry, { kind: "local" }>) => entry.deviceId === localDeviceId
              ? resolveLocalModel(await inventory, entry.engine, entry.model) : undefined,
          };
          const route = await resolveModelRoute(input).catch(() => undefined);
          const now = currentRoute(row.template.templateId);
          if (!route || !now || now.key === routeKey(route.source)) continue;
          await applyModelRoute({
            ...input,
            configure: async (profileId, entry) => { await prepareLocalRoute(entry); await saveProfileModel(management, profileId, entry); },
            capLocal: prepareVramCappedOllamaModel,
          }).catch(error => console.warn("[Assistant][Profiles] GPU memory re-route deferred:", error instanceof Error ? error.message : error));
        }
      } catch (error) {
        console.warn("[Assistant][Profiles] GPU memory check failed:", error instanceof Error ? error.message : error);
      } finally {
        running = false;
        if (pending && !stopped) void reconcile();
      }
    };
    const memoryTimer = window.setInterval(() => { void rerouteForMemory(); }, 60_000);
    void reconcile(true);
    reconcileProfilesRef.current = () => { void reconcile(true); };
    resumeProfilesRef.current = () => { if (failed || running) void reconcile(true); };
    const unsubscribe = historyReplication.subscribe(() => { void reconcile(false); });
    return () => {
      stopped = true;
      window.clearInterval(memoryTimer);
      unsubscribe();
      reconcileProfilesRef.current = () => undefined;
      resumeProfilesRef.current = () => undefined;
    };
  }, [historyReplication, communicationsManagement, state.hermesStatus, localDeviceId]);
  const desktopWorkspaceControllerRef =
    useRef<DesktopConversationWorkspaceController | null>(null);
  const visibleLocalControllerRef = useRef<DesktopConversationWorkspaceController | null>(null);
  const conversationAssemblyLifecycleRef = useRef<Promise<void>>(Promise.resolve());
  const [localConversationAssembly, setLocalConversationAssembly] = useState<AssistantConversationAssembly | null>(null);
  const personaReadinessRef = useRef<ReturnType<typeof createPresentationPromptReadinessSource> | null>(null);
  const presentationReadinessRef = useRef<ReturnType<typeof createPresentationPromptReadinessSource> | null>(null);
  const [presentationShellOpen, setPresentationShellOpen] = useState(false);
  const presentationShellRef = useRef<HTMLDivElement | null>(null);
  const [presentationNavigation] = useState(() => createDesktopPresentationNavigation(
    () => { if (presentationShellRef.current) { if (onPersonaPresentation) void openDesktopAssistant(); else setPrimaryView("chat"); } },
    open => { if (presentationShellRef.current) setPresentationShellOpen(open); },
    () => requestAnimationFrame(() => {
      const approval = presentationShellRef.current?.querySelector<HTMLElement>('[aria-label="Approval center"]');
      if (approval) { approval.setAttribute("tabindex", "-1"); approval.focus(); }
    }),
    openApprovalSettings,
  ));
  const [assistantPresentation, setAssistantPresentation] = useState<AssistantPresentation | null>(null);
  useEffect(() => {
    if (!onPersonaPresentation) return;
    const context = { navigation: presentationNavigation, shellOpen: false };
    const controller = visibleLocalControllerRef.current;
    if (!assistantPresentation || !controller) { onPersonaPresentation(null, context); return; }
    let active = true;
    void createDesktopPersonaPresentation(controller, { readiness: personaReadinessRef.current ?? undefined,
      call: isTauriEnvironment() ? { getSnapshot: nativeVoice.getSnapshot, subscribe: nativeVoice.subscribe,
        dispatch: async command => {
          if (command.action === "start") await nativeVoice.start(ttsSettingsRef.current.model === "pocket" ? "pocket" : "omnivoice");
          else if (command.action === "end") await nativeVoice.stop();
          else if (command.action === "mute") await nativeVoice.setMuted(command.enabled);
          else await nativeVoice.setSpeaker(command.enabled);
        } } : undefined })
      .then(presentation => { if (active) onPersonaPresentation(presentation, context); })
      .catch(() => { if (active) onPersonaPresentation(null, context); });
    return () => { active = false; onPersonaPresentation(null, context); };
  }, [assistantPresentation, onPersonaPresentation, presentationNavigation, nativeVoice]);
  const announcedFabricApprovalsRef = useRef(new Set<string>());
  const nativeTtsRef = useRef(nativeTtsPlayback());
  const ttsEngineRef = useRef(new LocalTtsEngine(nativeTtsRef.current));
  // Browser speech drives the desktop avatar's lip sync; native playback emits its own cues.
  useEffect(() => {
    const engine = ttsEngineRef.current;
    engine.onSpeech = callSpeech.onSpeech = cue => { reportCallSpeech(cue); void emitTo("avatar", "assistant-avatar-speech", cue).catch(() => undefined); };
    return () => { engine.onSpeech = callSpeech.onSpeech = undefined; };
  }, []);
  const speechPreferencesReadyRef = useRef(false);
  const responseSpeechRef = useRef(new ResponseSpeech(
    message => speakMessage(message.messageId, message.text, true),
    () => ttsEngineRef.current.prepare(ttsSettingsRef.current.model),
  ));
  const ttsSettingsRef = useRef({
    model: ttsModel,
    voice: ttsVoice,
    speed: ttsSpeed,
    autoRead: ttsAutoRead,
  });
  if (!harnessRef.current) {
    harnessRef.current = new TauriHermesHarnessAdapter(
      () => selectedModelRef.current,
      (profileId) => publishProfileChangeRef.current?.(profileId),
    );
  }
  useEffect(() => {
    if (state.hermesStatus !== "ready") return;
    let active = true;
    void harnessRef.current?.companionStatus?.().then(status => {
      if (!active) return;
      setCompanionEnabled(Boolean(status.enabled));
      if (status.companionModel) setCompanionModel(status.companionModel);
      if (status.workerModel) setWorkerModel(status.workerModel);
    }).catch(() => undefined);
    if (!isE2eEnabled()) {
      const model = ttsSettingsRef.current.model === "pocket" ? "pocket" : "omnivoice";
      void warmInstalledVoice(nativeTtsRef.current, model, () => active && ttsModelRef.current === model)
        .catch(error => { if (active) setTtsState({ phase: "error", message: String(error) }); });
    }
    return () => { active = false; };
  }, [state.hermesStatus]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!isTauriEnvironment()) return;
      try {
        const raw = await invoke<unknown>("assistant_desktop_device_capabilities");
        if (!cancelled) setAssistantCapabilities(assistantDeviceCapabilitiesSchema.parse(raw));
      } catch {
        // Capability advertisement is best-effort; host suggestion degrades without it.
      }
    })();
    return () => { cancelled = true; };
  }, [state.hermesStatus]);

  useEffect(() => {
    let cancelled = false;
    const computerNameRequest = loadNativeDesktopComputerName().then((computerName) => {
      if (!cancelled) setLocalComputerName(computerName);
      return computerName;
    });
    // Publish the saved opt-in with the first device profile. A later
    // metadata update can precede coordination presence initialization.
    const hosting = isTauriEnvironment()
      ? invoke<{ settings: { enabled: boolean } }>("assistant_desktop_inference_hosting_status")
        .then(status => status.settings.enabled === true).catch(() => false)
      : false;
    void Promise.all([loadNativeDesktopDeviceId(), computerNameRequest, hosting]).then(([deviceId, computerName, inferenceHostEnabled]) => {
      if (cancelled) return;
      setLocalDeviceId(deviceId);
      const host = authSession ? createDesktopMeshHostFromEnv(
        selectedModelRef.current,
        {
          ...ownerConnectionPolicy,
          inferenceHostEnabled,
          // Read, not a dependency: capability refreshes go through
          // setAssistantCapabilities() on the live host and must never restart
          // the OpenRTC device capability.
          assistantCapabilities: assistantCapabilitiesRef.current ?? undefined,
          approvedConversationPeerDeviceId: ownerConnectionPolicy?.approvedConversationPeerDeviceId,
          approvedOpenRtcPeerDeviceId: ownerConnectionPolicy?.approvedOpenRtcPeerDeviceId,
          files: deviceFiles,
          onRemoteActivity: sender => {
            if (enrolledInputs.current.has(sender)) void invoke("assistant_desktop_activity_mark", { source: "remote" }).catch(() => {});
          },
          onControlPlaneTrace: observeMeshTransport,
        },
        deviceId,
        authSession?.auth,
        authSession.principalId,
        computerName,
      ) : null;
      setMeshHost(host);
      setMeshObservationOwner({ host, principalId: authSession?.principalId });
    }).catch((error) => {
      console.error(
        "[Assistant][Device identity] initialization failed",
        error instanceof Error
          ? { name: error.name, message: error.message }
          : { name: "UnknownError" },
      );
      if (import.meta.env.VITE_ASSISTANT_DEVICE_DEBUG === "1") {
        void invoke("assistant_desktop_e2e_event", { event: JSON.stringify({
          kind: "desktop-device-identity-failed",
          error: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 400),
        }) }).catch(() => undefined);
      }
      if (!cancelled) {
        setAssistantSetupError(true);
        setDesktopWorkspaceNotice(workspaceMutationNotice(error, "load"));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    accountId,
    authSession?.principalId,
    ownerConnectionPolicy,
    meshActivation,
  ]);

  useEffect(() => {
    if (!meshHost || !assistantCapabilities) return;
    void meshHost.setAssistantCapabilities({
      ...assistantCapabilities,
      hermesReady: state.hermesStatus === "ready",
    }).catch(() => undefined);
  }, [meshHost, assistantCapabilities, state.hermesStatus]);

  useEffect(() => {
    if (!meshHost || !authSession) return;
    void meshHost.updateAuth(authSession.auth, authSession.principalId).catch((error) => {
      console.error("[Assistant][Account] OpenRTC token refresh failed", {
        message: error instanceof Error ? error.message : "unknown error",
      });
    });
  }, [meshHost, authSession]);

  useEffect(() => {
    if (meshHost) meshHost.voiceStream = async (deviceId, stream) => {
      const host = workspaceHostProtocolRef.current;
      if (!host) throw new Error("Host unavailable");
      await host.acceptVoiceStream(deviceId, stream);
    };
    meshHost?.setConversationHandler?.(handleConversationMessage);
    return () => { if (meshHost) meshHost.voiceStream = undefined; meshHost?.setConversationHandler?.(undefined); };
  }, [meshHost]);

  useEffect(() => {
    if (state.hermesStatus !== "ready") return;
    const harness = harnessRef.current;
    if (!harness?.manageModels) return;
    void loadProfileRouting(harness.manageModels.bind(harness)).catch(() => undefined);
  }, [state.hermesStatus]);

  useEffect(() => {
    let cancelled = false;
    const repository = harnessFleetRepositoryRef.current;
    const authorizeSender = async (deviceId: string) => {
      const paired = await getNativePairedConversationDevice(deviceId);
      return Boolean(paired && !paired.revokedAt);
    };
    const isRuntimeCommand = (message: Extract<HarnessWireMessage, { type: "command" }>) =>
      message.harnessId === createHarnessId(runtimeDeviceId, "default") && message.command.action.startsWith("device.runtimes.");
    const createRuntimeExecutor = (management: HermesManagementAdapter, authorityEpoch: string) =>
      new HermesHarnessCommandExecutor({
        management, hostDeviceId: runtimeDeviceId, harnessId: createHarnessId(runtimeDeviceId, "default"),
        profileId: "default", authorityEpoch, receipts: repository, authorizeSender, deviceRuntimes: deviceRuntimeHost,
      });
    if (!localDeviceId || state.hermesStatus !== "ready") {
      harnessCommandExecutorsRef.current.clear();
      setHarnessHandlerReady(false);
      const runtimeExecutor = localDeviceId ? (async () => {
        await repository?.initialize();
        const epoch = harnessAuthorityEpochRef.current ?? (await repository?.authority(localDeviceId))?.authorityEpoch
          ?? `authority-${localDeviceId}`;
        return createRuntimeExecutor(createTauriHermesManagementAdapter({ hostDeviceId: localDeviceId, version: "" }), epoch);
      })() : undefined;
      void runtimeExecutor?.catch(() => undefined);
      meshHost?.setHarnessHandler?.(async (message: HarnessWireMessage) => {
        if (remoteHarnessHostControllerRef.current?.receiveHarnessMessage(message)) return;
        if (message.type !== "command" || !localDeviceId || !meshHost) return;
        if (runtimeExecutor && isRuntimeCommand(message)) {
          const outcome = await (await runtimeExecutor).execute(message);
          await meshHost.sendHarnessMessage(outcome.ack);
          await meshHost.sendHarnessMessage(outcome.result);
          return;
        }
        // Answer instead of dropping, so the controller sees why right away and a
        // configured backup can take over.
        const outcome = harnessHostUnavailableOutcome(message, {
          hostDeviceId: localDeviceId,
          authorityEpoch: message.authorityEpoch,
          message: "Hermes on this computer is unavailable until Assistant setup finishes.",
        });
        await meshHost.sendHarnessMessage(outcome.ack);
        await meshHost.sendHarnessMessage(outcome.result);
      });
      return () => meshHost?.setHarnessHandler?.(undefined);
    }
    void getHermesStatus().then(async (status) => {
      if (cancelled || !status?.version) return;
      await repository?.initialize();
      const authorityEpoch = harnessAuthorityEpochRef.current
        ?? (await repository?.authority(localDeviceId))?.authorityEpoch
        ?? `authority-${localDeviceId}`;
      harnessAuthorityEpochRef.current = authorityEpoch;
      const management = createTauriHermesManagementAdapter({
        hostDeviceId: localDeviceId,
        version: status.version,
        selectedModel: () => selectedModelRef.current,
        modelCatalog: () => loadLocalTargetCatalog(localDeviceId),
        assignModelPurpose: async (_profileId, purpose, reference) => {
          await assignLocalModelPurpose(manageLocalModels, purpose, reference);
          return loadLocalTargetCatalog(localDeviceId);
        },
        executeRoleTurn: async (profileId, prompt, modelOverride) => {
          const result = await manageLocalModels({
            operation: "role_execute",
            profileId,
            prompt,
            ...(modelOverride ? { modelOverride } : {}),
          });
          if (result.status !== "ok" || !result.modelUsed || typeof result.replyText !== "string") {
            throw new Error(result.reason ?? "Hermes could not execute the requested role turn.");
          }
          return roleExecuteResultSchema.parse({
            profileId: result.profileId ?? profileId,
            hostDeviceId: localDeviceId,
            modelUsed: result.modelUsed,
            replyText: result.replyText,
            latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : 0,
            ...(typeof result.servedContextTokens === "number" ? { servedContextTokens: result.servedContextTokens } : {}),
          });
        },
      });
      hermesManagementRef.current = management;
      setCommunicationsManagement(management);
      const migrationCoordinator = repository
        ? new HermesJobMigrationCoordinator({
            source: management,
            repository,
            resolveTarget: async (input) => {
              if (input.targetHostDeviceId !== localDeviceId) {
                const controller = remoteHarnessHostControllerRef.current;
                const rpc = harnessRpcClientRef.current;
                if (!controller || !rpc) throw new Error("Remote Hermes host management is not ready.");
                const route = await controller.routeForHarness(
                  input.targetHostDeviceId,
                  input.targetHarnessId,
                  input.targetAuthorityEpoch,
                );
                return {
                  hostDeviceId: input.targetHostDeviceId,
                  harnessId: input.targetHarnessId,
                  profileId: input.targetProfileId,
                  authorityEpoch: route.authorityEpoch,
                  management: new RemoteHermesManagementAdapter({
                    rpc,
                    route,
                    profileId: input.targetProfileId,
                  }),
                };
              }
              const target = (await management.harnesses(localDeviceId, authorityEpoch))
                .find((harness) => harness.harnessId === input.targetHarnessId);
              if (!target) throw new Error("The selected Hermes migration target is unavailable.");
              return {
                hostDeviceId: localDeviceId,
                harnessId: target.harnessId,
                profileId: target.profileId,
                authorityEpoch,
                management,
              };
            },
          })
        : undefined;
      jobMigrationCoordinatorRef.current = migrationCoordinator;
      // Profile commands from paired devices run through this owner; publish their
      // result like local edits so every device's roster reflects the change.
      const profileOwner = new TauriHermesHarnessAdapter(
        () => selectedModelRef.current,
        (profileId) => publishProfileChangeRef.current?.(profileId),
      );
      const catalogRevision = repository ? (await repository.nextEventPosition()).sequence : Date.now();
      if (cancelled) return;
      const profileRevisions = new Map<string, number>();
      let localProfileIds = new Map<string, string>();
      const localHarnesses = async () => {
        const [harnesses, editable] = await Promise.all([
          management.harnesses(localDeviceId, authorityEpoch),
          profileOwner.manageModels({ operation: "profiles_list" }).catch(() => undefined),
        ]);
        const profiles = new Map(editable?.profiles?.map((profile) => [profile.profileId, profile]));
        const inventory = await management.modelStatus("default").catch(() => undefined);
        return harnesses.map((harness) => {
          const profile = profiles.get(harness.profileId);
          const selectedModel = profile?.model || harness.modelLabel || undefined;
          return harnessDescriptorSchema.parse({
            ...harness,
            displayName: profile?.displayName ?? harness.displayName,
            description: profile?.description,
            protected: profile?.protected,
            provider: profile?.provider || undefined,
            selectedModel,
            availableModels: inventory?.availableModels,
            revision: profileRevisions.get(harness.profileId) ?? catalogRevision,
          });
        });
      };
      const isDesktopHarnessHost = (deviceId: string) => (meshHost?.getSnapshot().connectedDevices ?? [])
        .find((device) => device.deviceId === deviceId)?.capabilities
        .some((capability) => capability.id === "assistant.harness.v1" && capability.kind === "host") ?? false;
      const listAccountHarnesses = async (requestingDeviceId: string) => {
        const local = await localHarnesses();
        // Host-to-host discovery deliberately returns only the target's local
        // catalog. This prevents recursive fleet fan-out while controllers get
        // an account-wide projection assembled by their host.
        if (isDesktopHarnessHost(requestingDeviceId)) return local;
        const controller = remoteHarnessHostControllerRef.current;
        if (controller) {
          const targets = (meshHost?.getSnapshot().connectedDevices ?? [])
            .filter((device) => device.deviceId !== localDeviceId)
            .filter((device) => device.capabilities.some(
              (capability) => capability.id === "assistant.harness.v1" && capability.kind === "host",
            ));
          await Promise.allSettled(targets.map((target) => controller.discover(target.deviceId)));
        }
        return [...local, ...(controller?.knownHarnesses() ?? [])]
          .filter((harness, index, all) => all.findIndex((item) => item.harnessId === harness.harnessId) === index);
      };
      // Device-wide commands use the default address and do not depend on
      // profile enumeration, model status, or job restoration.
      const deviceSettingsHarnessId = createHarnessId(localDeviceId, "default");
      const deviceSettings = async (voiceModel?: DeviceView["voiceModel"]) => {
        const view = await readLocalDeviceViewRef.current(voiceModel);
        if (voiceModel) {
          ttsModelRef.current = voiceModel;
          setTtsModel(voiceModel);
        }
        return view;
      };
      const deviceSettingsExecutor = new HermesHarnessCommandExecutor({
        management,
        hostDeviceId: localDeviceId,
        harnessId: deviceSettingsHarnessId,
        profileId: "default",
        authorityEpoch,
        receipts: repository,
        authorizeSender,
        deviceSettings,
      });
      const deviceRuntimeExecutor = createRuntimeExecutor(management, authorityEpoch);
      deviceRuntimeHost.changed();
      const reconcileExecutors = async () => {
        const harnesses = await localHarnesses();
        localProfileIds = new Map(harnesses.map((harness) => [harness.harnessId, harness.profileId]));
        const previous = harnessCommandExecutorsRef.current;
        harnessCommandExecutorsRef.current = new Map(harnesses.map((harness) => [
          harness.harnessId,
          previous.get(harness.harnessId) ?? new HermesHarnessCommandExecutor({
            management,
            hostDeviceId: localDeviceId,
            harnessId: harness.harnessId,
            profileId: harness.profileId,
            authorityEpoch,
            receipts: repository,
            authorizeSender,
            migrationCoordinator,
            listHarnesses: listAccountHarnesses,
            profileControl: (command) => profileOwner.manageModels(command),
            deviceSettings,
          }),
        ]));
        return harnesses;
      };
      // Harness commands (including remote model.status) only need executors.
      // Jobs prefetch / migration recovery must not gate model or chat control.
      // The first read can lose a race with Hermes setup, which fails fast while
      // it owns configuration; a later command retries instead of reusing that
      // rejection for the rest of the process.
      const executorsReady = retryUntilReady(reconcileExecutors);
      const startupExecutors = async () => {
        for (let attempt = 1; ; attempt += 1) {
          try {
            return await executorsReady();
          } catch (error) {
            if (cancelled || attempt >= 5) throw error;
            await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
          }
        }
      };
      const broadcastProfileEvent = async (
        change: Pick<HarnessEventEnvelope, "harnessId" | "authorityEpoch" | "event" | "payload">,
        controllersOnly = false,
      ) => {
        if (!repository || !meshHost) return;
        const devices = (await listNativePairedConversationDevices() ?? [])
          .filter((device) => !device.revokedAt && (!controllersOnly || !isDesktopHarnessHost(device.deviceId)));
        await Promise.allSettled(devices.map(async (device) => {
          const position = await repository.nextEventPosition();
          const now = new Date();
          const event = harnessEventEnvelopeSchema.parse({
            ...change,
            protocolVersion: 1,
            type: "event",
            messageId: `message-${crypto.randomUUID()}`,
            eventId: `event-${crypto.randomUUID()}`,
            senderDeviceId: localDeviceId,
            targetDeviceId: device.deviceId,
            issuedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
            sequence: position.sequence,
            cursor: position.cursor,
          });
          await repository.appendEvent(event);
          await meshHost.sendHarnessMessage(event);
        }));
      };
      let profilePublication = Promise.resolve();
      const publishProfileChange = (profileId: string) => {
        const publish = profilePublication.then(async () => {
          if (cancelled) return;
          const revision = repository ? (await repository.nextEventPosition()).sequence : Date.now();
          profileRevisions.set(profileId, revision);
          const harnesses = await reconcileExecutors();
          const harnessId = createHarnessId(localDeviceId, profileId);
          const harness = harnesses.find((item) => item.harnessId === harnessId);
          setHarnessFleet((current) => ({
            ...current,
            harnesses: Object.fromEntries([
              ...Object.entries(current.harnesses).filter(([, item]) => item.hostDeviceId !== localDeviceId),
              ...harnesses.map((item) => [item.harnessId, item] as const),
            ]),
          }));
          await broadcastProfileEvent({
            harnessId,
            authorityEpoch,
            event: harness ? "fleet.changed" : "fleet.removed",
            payload: harness ? normalizeHarnessJson(harness) : undefined,
          });
        });
        profilePublication = publish.catch((error: unknown) => {
          if (!cancelled) setHarnessSettingsError(error instanceof Error ? error.message : String(error));
        });
        return profilePublication;
      };
      publishProfileChangeRef.current = publishProfileChange;
      const managementReady = startupExecutors().then(async (harnesses) => {
        if (meshHost && !cancelled) setHarnessHandlerReady(true);
        await migrationCoordinator?.recover().catch((error) => {
          if (!cancelled) setHarnessTasksError(error instanceof Error ? error.message : String(error));
        });
        const settled = await Promise.allSettled(
          harnesses.map((harness) => management.listJobs(harness.profileId)),
        );
        const jobs = settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
        const failed = settled.find((result) => result.status === "rejected");
        if (!cancelled && failed && failed.status === "rejected") {
          setHarnessTasksError(
            failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
          );
        }
        if (cancelled) return;
        setHarnessFleet({
          harnesses: Object.fromEntries(harnesses.map((item) => [item.harnessId, item])),
          jobs: Object.fromEntries(jobs.map((item) => [item.jobId, item])),
          migrations: {},
          runs: {},
        });
        setSelectedHarnessId((current) => current ?? harnesses[0]?.harnessId);
      });
      void managementReady.catch((error) => {
        if (!cancelled) setHarnessTasksError(error instanceof Error ? error.message : String(error));
      });
      if (meshHost) meshHost.setHarnessHandler(async (message: HarnessWireMessage) => {
        const controller = remoteHarnessHostControllerRef.current;
        if (controller?.receiveHarnessMessage(message)) return;
        if (message.type === "event" && controller?.applyFleetEvent(message)) {
          setHarnessFleet((current) => reduceHarnessFleetEvent(current, message));
          const { harnessId, authorityEpoch, event, payload } = message;
          await broadcastProfileEvent({ harnessId, authorityEpoch, event, payload }, true);
          return;
        }
        if (message.type !== "command") return;
        let resultSent = false;
        try {
          const isDeviceSettings = message.command.action === "device.settings" && message.harnessId === deviceSettingsHarnessId;
          const runtimeCommand = isRuntimeCommand(message);
          try {
            if (!isDeviceSettings && !runtimeCommand) await executorsReady();
          } catch (error) {
            // Answer an enrolled controller instead of letting it time out.
            if (await authorizeSender(message.senderDeviceId).catch(() => false)) {
              const outcome = harnessHostUnavailableOutcome(message, { hostDeviceId: localDeviceId, authorityEpoch });
              await meshHost.sendHarnessMessage(outcome.ack);
              await meshHost.sendHarnessMessage(outcome.result);
            }
            throw error;
          }
          let executor = runtimeCommand ? deviceRuntimeExecutor : isDeviceSettings ? deviceSettingsExecutor
            : harnessCommandExecutorsRef.current.get(message.harnessId);
          if (!executor && message.harnessId.startsWith(`hermes:${localDeviceId}:`)
            && ["profile.read", "model.status", "model.configure"].includes(message.command.action)
            && await authorizeSender(message.senderDeviceId)) {
            await reconcileExecutors();
            executor = harnessCommandExecutorsRef.current.get(message.harnessId);
          }
          if (!executor && message.command.action === "profile.delete" && repository
            && message.harnessId === createHarnessId(localDeviceId, message.command.profileId)) {
            const receipt = await repository.result(message.command.commandId);
            if (receipt?.action === "profile.delete" && receipt.status === "completed") {
              executor = new HermesHarnessCommandExecutor({
                management, hostDeviceId: localDeviceId, harnessId: message.harnessId,
                profileId: message.command.profileId, authorityEpoch, receipts: repository, authorizeSender,
              });
            }
          }
          if (!executor) throw new Error("Harness command targets an unknown Hermes profile.");
          const outcome = await executor.execute(message);
          const command = message.command;
          if (!outcome.duplicate && outcome.result.status === "completed") {
            switch (command.action) {
              case "profile.create":
              case "profile.update":
              case "profile.delete":
              case "profile.start":
              case "profile.stop":
                void publishProfileChange(command.profileId);
                break;
              case "model.configure":
              case "model.assign": {
                const profileId = localProfileIds.get(message.harnessId);
                if (profileId) void publishProfileChange(profileId);
                break;
              }
            }
          }
          await meshHost.sendHarnessMessage(outcome.ack);
          if (repository && message.command.action === "jobs.list" && message.command.afterCursor) {
            for (const event of await repository.eventsAfter(message.senderDeviceId, message.command.afterCursor)) {
              await meshHost.sendHarnessMessage(event);
            }
          }
          await meshHost.sendHarnessMessage(outcome.result);
          resultSent = true;
          if (!outcome.duplicate && repository && outcome.result.status === "completed") {
            const action = message.command.action;
            const isJobMutation = ["jobs.create", "jobs.update", "jobs.delete", "jobs.pause", "jobs.resume", "jobs.run"].includes(action);
            if (isJobMutation) {
              const devices = (await listNativePairedConversationDevices() ?? [])
                .filter((device) => !device.revokedAt);
              const payload = outcome.result.payload;
              const deletedJobId = action === "jobs.delete" && payload && typeof payload === "object"
                ? (payload as Record<string, unknown>).jobId
                : undefined;
              const job = action === "jobs.delete" ? undefined : hermesJobSchema.parse(payload);
              // Remote controller mutations must update the host UI too. The
              // per-controller events below are transport projections; Hermes'
              // canonical read-back in the command result remains the source of
              // truth for the local projection.
              setHarnessFleet((current) => {
                const next = structuredClone(current);
                if (typeof deletedJobId === "string") delete next.jobs[deletedJobId];
                if (job) next.jobs[job.jobId] = job;
                return next;
              });
              for (const device of devices) {
                const position = await repository.nextEventPosition();
                const now = new Date();
                const event = harnessEventEnvelopeSchema.parse({
                  protocolVersion: 1,
                  type: "event",
                  messageId: `message-${crypto.randomUUID()}`,
                  eventId: `event-${crypto.randomUUID()}`,
                  senderDeviceId: localDeviceId,
                  targetDeviceId: device.deviceId,
                  harnessId: message.harnessId,
                  authorityEpoch,
                  issuedAt: now.toISOString(),
                  expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
                  event: action === "jobs.delete" ? "job.deleted" : "job.changed",
                  sequence: position.sequence,
                  cursor: position.cursor,
                  jobId: typeof deletedJobId === "string" ? deletedJobId : job?.jobId,
                  payload: job ? normalizeHarnessJson(job) : undefined,
                });
                await repository.appendEvent(event);
                await meshHost.sendHarnessMessage(event);
              }
            }
            if (action === "jobs.migrate") {
              const migration = jobMigrationSchema.parse(outcome.result.payload);
              emitE2eEvent("harness-migration-projection", {
                app: "desktop",
                stage: "readback-started",
                targetHostDeviceId: migration.targetHostDeviceId,
              });
              const currentHarnesses = await management.harnesses(localDeviceId, authorityEpoch);
              const localJobs = (await Promise.all(
                currentHarnesses.map((harness) => management.listJobs(harness.profileId)),
              )).flat();
              let remoteJobs = [] as typeof localJobs;
              if (migration.targetHostDeviceId !== localDeviceId) {
                const controller = remoteHarnessHostControllerRef.current;
                const rpc = harnessRpcClientRef.current;
                if (controller && rpc) {
                  const route = await controller.routeForHarness(
                    migration.targetHostDeviceId,
                    migration.targetHarnessId,
                    migration.targetAuthorityEpoch,
                  );
                  remoteJobs = await new RemoteHermesManagementAdapter({
                    rpc,
                    route,
                    profileId: migration.targetProfileId,
                  }).listJobs(migration.targetProfileId);
                }
              }
              const jobs = [...localJobs, ...remoteJobs];
              emitE2eEvent("harness-migration-projection", {
                app: "desktop",
                stage: "readback-completed",
                localJobCount: localJobs.length,
                remoteJobCount: remoteJobs.length,
              });
              setHarnessFleet((current) => ({
                ...current,
                jobs: Object.fromEntries(jobs.map((job) => [job.jobId, job])),
                migrations: { ...current.migrations, [migration.migrationId]: migration },
              }));
              for (const device of (await listNativePairedConversationDevices() ?? []).filter((item) => !item.revokedAt)) {
                for (const job of jobs.filter((item) => item.harnessId === migration.sourceHarnessId || item.harnessId === migration.targetHarnessId)) {
                  const jobPosition = await repository.nextEventPosition();
                  const jobNow = new Date();
                  const jobEvent = harnessEventEnvelopeSchema.parse({
                    protocolVersion: 1,
                    type: "event",
                    messageId: `message-${crypto.randomUUID()}`,
                    eventId: `event-${crypto.randomUUID()}`,
                    senderDeviceId: localDeviceId,
                    targetDeviceId: device.deviceId,
                    harnessId: job.harnessId,
                    authorityEpoch,
                    issuedAt: jobNow.toISOString(),
                    expiresAt: new Date(jobNow.getTime() + 24 * 60 * 60_000).toISOString(),
                    event: "job.changed",
                    sequence: jobPosition.sequence,
                    cursor: jobPosition.cursor,
                    jobId: job.jobId,
                    payload: normalizeHarnessJson(job),
                  });
                  await repository.appendEvent(jobEvent);
                  await meshHost.sendHarnessMessage(jobEvent);
                  emitE2eEvent("harness-migration-projection", {
                    app: "desktop",
                    stage: "job-published",
                    targetDeviceId: device.deviceId,
                    jobId: job.jobId,
                    harnessId: job.harnessId,
                    enabled: job.enabled,
                  });
                }
                const position = await repository.nextEventPosition();
                const now = new Date();
                const event = harnessEventEnvelopeSchema.parse({
                  protocolVersion: 1,
                  type: "event",
                  messageId: `message-${crypto.randomUUID()}`,
                  eventId: `event-${crypto.randomUUID()}`,
                  senderDeviceId: localDeviceId,
                  targetDeviceId: device.deviceId,
                  harnessId: message.harnessId,
                  authorityEpoch,
                  issuedAt: now.toISOString(),
                  expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
                  event: "job.migration.changed",
                  sequence: position.sequence,
                  cursor: position.cursor,
                  jobId: migration.sourceJobId,
                  payload: normalizeHarnessJson(migration),
                });
                await repository.appendEvent(event);
                await meshHost.sendHarnessMessage(event);
                emitE2eEvent("harness-migration-projection", {
                  app: "desktop",
                  stage: "migration-published",
                  targetDeviceId: device.deviceId,
                  migrationId: migration.migrationId,
                });
              }
            }
          }
        } catch (error) {
          emitE2eEvent("harness-command-error", {
            app: "desktop",
            action: message.command.action,
            message: error instanceof Error ? error.message : String(error),
          });
          if (resultSent || !localDeviceId) throw error;
          // Refusals before a result was produced are answered, not dropped.
          await meshHost.sendHarnessMessage(createHarnessCommandRejection(message, {
            hostDeviceId: localDeviceId,
            now: new Date(),
            error,
          }));
        }
      });
    }).catch((error) => {
      console.error("[Assistant][Hermes fleet] management initialization failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return () => {
      cancelled = true;
      harnessCommandExecutorsRef.current.clear();
      hermesManagementRef.current = undefined;
      publishProfileChangeRef.current = undefined;
      setCommunicationsManagement(undefined);
      jobMigrationCoordinatorRef.current = undefined;
      meshHost?.setHarnessHandler(undefined);
      setHarnessHandlerReady(false);
    };
  }, [localDeviceId, meshHost, state.hermesStatus, deviceRuntimeHost, runtimeDeviceId]);

  useEffect(() => {
    // Peers discover this host from the roster role, so advertise it only while
    // a request would be answered: host pairing and the harness handler are ready.
    void meshHost?.setHarnessHostAvailable?.(hostPairingReady && harnessHandlerReady)?.catch(() => undefined);
  }, [meshHost, hostPairingReady, harnessHandlerReady]);

  useEffect(() => {
    // devices.start captures the initial profile. Announcements made while
    // it is still activating cannot update that profile.
    if (!meshHost || !meshStarted) return;
    let initialReadCurrent = true;
    const apply = (enabled: boolean) => {
      void meshHost.setInferenceHostAvailable(hostPairingReady && enabled).catch(() => undefined);
    };
    const unsubscribe = deviceRuntimeHost.subscribe((event) => {
      if (event.kind !== "snapshot") return;
      initialReadCurrent = false;
      apply(Boolean(event.snapshot.inferenceHostingEnabled));
    });
    void deviceRuntimeHost.read().then((snapshot) => {
      if (initialReadCurrent) apply(Boolean(snapshot.inferenceHostingEnabled));
    }).catch(() => undefined);
    return () => {
      initialReadCurrent = false;
      unsubscribe();
    };
  }, [meshHost, meshStarted, hostPairingReady, deviceRuntimeHost]);

  useEffect(() => {
    const identity = hostDeviceIdentityRef.current;
    if (!meshHost || !hostPairingReady || !identity) return;
    const rpc = new HarnessRpcClient({
      send: (message) => meshHost.sendHarnessMessage(message),
      timeoutMs: 30_000,
    });
    const controller = new RemoteHarnessHostController({
      identity,
      transport: meshHost,
      rpc,
    });
    harnessRpcClientRef.current = rpc;
    remoteHarnessHostControllerRef.current = controller;
    setRuntimeController(controller);
    return () => {
      controller.close();
      rpc.close();
      remoteHarnessDiscoveryRef.current.clear();
      if (remoteHarnessHostControllerRef.current === controller) {
        remoteHarnessHostControllerRef.current = undefined;
      setRuntimeController(undefined);
      }
      if (harnessRpcClientRef.current === rpc) harnessRpcClientRef.current = undefined;
    };
  }, [hostPairingReady, meshHost]);

  useEffect(() => {
    const controller = remoteHarnessHostControllerRef.current;
    if (!controller || state.hermesStatus !== "ready") return;
    const targets = meshSnapshot.connectedDevices
      .filter((device) => device.deviceId !== meshHost?.deviceId)
      .filter((device) => device.capabilities.some(
        (capability) => capability.id === "assistant.harness.v1" && capability.kind === "host",
      ));
    // A host that left the roster is rediscovered when it returns (restart, new catalog).
    const connected = new Set(targets.map((target) => target.deviceId));
    for (const deviceId of remoteHarnessDiscoveryRef.current) {
      if (!connected.has(deviceId)) remoteHarnessDiscoveryRef.current.delete(deviceId);
    }
    for (const target of targets) {
      if (remoteHarnessDiscoveryRef.current.has(target.deviceId)) continue;
      remoteHarnessDiscoveryRef.current.add(target.deviceId);
      void controller.discover(target.deviceId).then((harnesses) => {
        // Snapshot churn re-runs this effect while discovery is in flight; the
        // device stays marked discovered, so its result must still be applied.
        // Only a replaced controller (which clears the marks) makes it stale.
        if (remoteHarnessHostControllerRef.current !== controller) return;
        setHarnessFleet((current) => ({
          ...current,
          harnesses: {
            ...Object.fromEntries(Object.entries(current.harnesses).filter(([, item]) => item.hostDeviceId !== target.deviceId)),
            ...Object.fromEntries(harnesses.map((harness) => [harness.harnessId, harness])),
          },
        }));
      }).catch((error) => {
        remoteHarnessDiscoveryRef.current.delete(target.deviceId);
        emitE2eEvent("remote-harness-discovery-error", {
          app: "desktop",
          targetDeviceId: target.deviceId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }, [meshHost, meshSnapshot, state.hermesStatus, hostPairingReady]);

  // Every desktop of the account enrolls the others it reaches, with the same
  // signed exchange a phone uses, so each holds the other's key first-hand.
  const enrollingDesktopsRef = useRef(new Set<string>());
  useEffect(() => {
    const controller = remoteHarnessHostControllerRef.current;
    if (!controller || !localDeviceId) return;
    for (const deviceId of desktopsToEnroll(meshSnapshot.connectedDevices, pairedDevices, meshHost?.deviceId)) {
      if (enrollingDesktopsRef.current.has(deviceId)) continue;
      enrollingDesktopsRef.current.add(deviceId);
      void controller.ensureEnrolled(deviceId).then(async (peer) => {
        // Its own request may have enrolled it here first; a revocation also stays.
        if (await getNativePairedConversationDevice(deviceId)) return;
        await pairNativeConversationDevice({
          deviceId, hostDeviceId: localDeviceId, signingPublicKey: canonicalJwk(peer.hostSigningPublicKey),
          pairingEpoch: peer.enrollmentEpoch, pairedAt: new Date().toISOString(),
        });
        setPairedDevices(await listNativePairedConversationDevices() ?? []);
      }).catch((error: unknown) => {
        console.warn("[Assistant][Device enrollment] Could not enroll a computer:", error instanceof Error ? error.message : error);
      }).finally(() => enrollingDesktopsRef.current.delete(deviceId));
    }
  }, [meshHost, meshSnapshot, hostPairingReady, pairedDevices, localDeviceId]);

  // Replication triggers: a newly settled OpenRTC route starts replication with
  // that peer. No dialing or timers; OpenRTC owns the route lifecycle.
  useEffect(() => {
    if (!historyReplication || !hostPairingReady) return;
    for (const deviceId of historyReplication.newlySettledPeers(meshSnapshot)) {
      void workspaceHostProtocolRef.current?.replicaPeerReady(deviceId).catch((error: unknown) => {
        console.warn("[Assistant][Replicated history] Advertisement failed:", error instanceof Error ? error.message : error);
      });
    }
  }, [historyReplication, hostPairingReady, meshSnapshot]);

  // Forked histories are durable roster facts; Devices asks the user to act on them.
  const [forkedDevices, setForkedDevices] = useState<Awaited<ReturnType<DesktopHistoryReplication["store"]["accountDevices"]>>>([]);
  useEffect(() => {
    if (!historyReplication) return;
    let active = true;
    const reload = () => {
      void historyReplication.store.accountDevices().then(rows => {
        if (active) setForkedDevices(rows.filter(row => row.forked));
      }, () => undefined);
    };
    reload();
    const unsubscribe = historyReplication.subscribe(reload);
    return () => { active = false; unsubscribe(); };
  }, [historyReplication]);

  // The user may revoke a device or allow it again on another computer, or with `avatar devices`.
  useEffect(() => {
    if (!historyReplication) return;
    let active = true;
    const unsubscribe = historyReplication.subscribe(() => {
      void listNativePairedConversationDevices().then(rows => {
        if (active && rows) setPairedDevices(current => JSON.stringify(current) === JSON.stringify(rows) ? current : rows);
      }, () => undefined);
    });
    return () => { active = false; unsubscribe(); };
  }, [historyReplication]);

  // Enrollment and revocation change the replicated roster.
  useEffect(() => {
    if (!historyReplication || !isTauriEnvironment()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen("assistant://replica-changed", () => {
      if (!active) return;
      historyReplication.notifyChanged();
      void workspaceHostProtocolRef.current?.replicaLocalCommitted().catch(() => undefined);
    }).then(stop => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => undefined);
    return () => { active = false; unlisten?.(); };
  }, [historyReplication]);

  useEffect(() => {
    if (!historyReplication) return;
    void historyReplication.refreshPairings()
      .then(async () => {
        const protocol = workspaceHostProtocolRef.current;
        if (!protocol) return;
        // A peer that was already connected before pairing completed was skipped
        // by newlySettledPeers; trigger replicaPeerReady so both frontier sync
        // and live stream subscriptions start immediately.
        const snapshot = meshHostRef.current?.getSnapshot() ?? EMPTY_DESKTOP_MESH_SNAPSHOT;
        for (const deviceId of historyReplication.newlySettledPeers(snapshot)) {
          await protocol.replicaPeerReady(deviceId).catch(() => undefined);
        }
        await protocol.replicaLocalCommitted();
      })
      .catch((error: unknown) => {
        console.warn("[Assistant][Replicated history] Roster update failed:", error instanceof Error ? error.message : error);
      });
  }, [historyReplication, pairedDevices]);

  useEffect(() => {
    if (!localDeviceId) return;
    let cancelled = false;
    let assembly: AssistantConversationAssembly | undefined;
    let stopLogRefresh: (() => void) | undefined;
    const setup = conversationAssemblyLifecycleRef.current.then(async () => {
      if (cancelled) return;
      try {
        const harnessRepository = harnessFleetRepositoryRef.current;
        await harnessRepository?.initialize();
        harnessAuthorityEpochRef.current = (await harnessRepository?.authority(localDeviceId))?.authorityEpoch
          ?? `authority-${localDeviceId}`;
        const durablePairedDevices = await listNativePairedConversationDevices();
        if (!cancelled && durablePairedDevices) {
          setPairedDevices(durablePairedDevices);
        }
        if (cancelled) return;
        const identity = await loadOrCreateHostDeviceIdentity(localDeviceId, {
          load: loadNativePairingIdentity,
          store: storeNativePairingIdentity,
        });
        if (cancelled) return;
        if (durablePairedDevices) {
          const current = await refreshPairingEpochs(identity, durablePairedDevices, pairNativeConversationDevice);
          if (cancelled) return;
          setPairedDevices(current);
        }
        // Replicated threads are the only history. The store must know
        // this computer is its host before history can open, even on first launch.
        await executorStoreRef.current.initialize(localDeviceId);
        if (cancelled) return;
        const history = await createDesktopHistoryReplication({
            invoke: invokeNativeHistoryReplica,
            accountId: accountId ?? `local:${localDeviceId}`,
            hostDeviceId: localDeviceId,
            hostDisplayName: desktopDisplayName(import.meta.env.VITE_OPENRTC_DEVICE_NAME || "Desktop", await loadNativeDesktopComputerName()),
            listPairedDevices: async () => (await listNativePairedConversationDevices()) ?? [],
            routes: () => meshHostRef.current?.getSnapshot() ?? EMPTY_DESKTOP_MESH_SNAPSHOT,
            send: async (envelope) => {
              const liveMeshHost = meshHostRef.current;
              if (!liveMeshHost) throw new Error("Sign in to connect another device.");
              await liveMeshHost.sendConversationWorkspaceEnvelope(envelope);
            },
            committed: async () => { await workspaceHostProtocolRef.current?.replicaLocalCommitted(); },
          }).catch((error: unknown) => {
            console.warn("[Assistant][Replicated history] Unavailable for this launch:", error instanceof Error ? error.message : error);
            return undefined;
          });
        if (cancelled) return;
        // Publish replicated history right away so Profiles and Model Configs
        // render immediately without waiting on background harness initialization.
        setHistoryReplication(history);
        assembly = await createAssistantConversationAssembly({
          accountId,
          voiceProjection,
          service: {
            repository: executorStoreRef.current,
            harness: harnessRef.current!,
            hostDeviceId: localDeviceId,
            replicatedExecution: history?.execution,
            deferSessionReattachment: true,
            routeInputs: history ? async () => JSON.stringify(await Promise.all([
              history.store.profileTemplates(), history.store.modelConfigs(),
            ])) : undefined,
            prepareRoute: history ? async conversationId => {
              // Read what this computer can run while the profile's preferences are checked.
              const inventory = readLocalDeviceViewRef.current();
              const memory = readRouteMemoryRef.current(inventory);
              void memory.catch(() => undefined);
              const profileId = conversationId.split(":task:")[0] || conversationId;
              const profile = (await history.store.profileTemplates()).find(row =>
                row.kind === "profile_template_put" && row.template.templateId === profileId);
              if (profile?.kind === "profile_template_put") {
                await applyProfilePreferences(harnessRef.current!, profile.template);
              }
              return applyModelRoute({
                store: history.store,
                conversationId,
                canUseCloud: cloudModelAvailability(),
                resolveLocal: async entry => {
                  if (entry.deviceId !== localDeviceId) return undefined;
                  const view = await inventory;
                  return resolveLocalModel(view, entry.engine, entry.model);
                },
                memory: await memory,
                ownModel: () => readOwnChatModelRef.current(inventory),
                deviceName: deviceId => {
                  if (deviceId === localDeviceId) return localDisplayNameRef.current;
                  return meshHostRef.current?.getSnapshot().accountDevices?.find(device => device.deviceId === deviceId)?.displayName
                    ?? settingsDevicesRef.current.find(device => device.id === deviceId)?.name;
                },
                configure: async (profileId, entry) => {
                  const management = hermesManagementRef.current;
                  if (!management?.modelStatus || !management.configureModel) throw new Error("Hermes is not ready.");
                  await prepareLocalRoute(entry);
                  await saveProfileModel(management, profileId, entry);
                },
                capLocal: prepareVramCappedOllamaModel,
              });
            } : undefined,
            workspaceForConversation: async () => (await getNativeHermesWorkspace()) ?? undefined,
            onBackgroundProfile: ({ conversationId, sourceConversationId, profileId }) => {
              setBackgroundProfiles(current => current[conversationId]?.profileId === profileId
                && current[conversationId]?.sourceConversationId === sourceConversationId ? current
                : { ...current, [conversationId]: { sourceConversationId, profileId } });
            },
            onCommitted: async () => {
              // Telling other devices must not hold the turn: one may be asleep.
              void workspaceHostProtocolRef.current?.publishCommitted().catch(() => undefined);
              await desktopWorkspaceControllerRef.current?.refresh();
            },
            onRunRoute: (run, route) => {
              setLiveRunRoutes(current => current[run.runId] === route ? current : { ...current, [run.runId]: route });
            },
            onRunSettled: (run) => {
              workspaceHostProtocolRef.current?.speakCallReply(run);
              setLiveRunRoutes(current => {
                if (!(run.runId in current)) return current;
                const { [run.runId]: _settled, ...rest } = current;
                return rest;
              });
              desktopWorkspaceControllerRef.current?.endRun(run.runId);
              resumeProfilesRef.current();
            },
            onStream: async (event) => {
              const computerUseRequestId = hermesComputerUseRequestId(event);
              if (computerUseRequestId && !computerUsePermissionOffersRef.current.has(computerUseRequestId)) {
                computerUsePermissionOffersRef.current.add(computerUseRequestId);
                void hermesManagementRef.current?.featureStatus("default").then((statuses) => {
                  const status = statuses.find((item) => item.feature === "computer_use");
                  if (status?.configuration?.canGrant === true && status.configuration.installed === true && status.configuration.ready !== true) {
                    setComputerUsePermissionsHarnessId(createHarnessId(localDeviceId, "default"));
                    setComputerUsePermissionsPhase("idle");
                    setComputerUsePermissionsError("");
                    setComputerUsePermissionsOpen(true);
                  }
                }).catch(() => undefined);
              }
              desktopWorkspaceControllerRef.current?.applyStream(event);
              await workspaceHostProtocolRef.current?.publishStream(event);
            },
            onScreenFrame: async (frame) => {
              setHermesScreenFrame(frame);
              try {
                const delivered = await workspaceHostProtocolRef.current?.publishAgentScreenFrame(frame);
                setState((current) => addLlmSetupLog(current, "info", `Agent Screen sent to ${delivered ?? 0} subscribed devices.`, new Date().toISOString()));
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                setState((current) => addLlmSetupLog(current, "error", `Agent Screen delivery failed: ${detail}`, new Date().toISOString()));
                throw error;
              }
            },
            onHarnessSessionEvidence: (evidence) => {
              emitE2eEvent("workspace-harness-session", {
                app: "desktop",
                channelId: "assistant.conversation.v1",
                workspaceProtocolVersion:
                  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
                ...evidence,
              });
            },
            onError: () => {
              console.error(
                "[Assistant][Conversation workspace] operation failed; see local diagnostics.",
              );
            },
          },
          protocol: {
            replication: history?.protocolOptions,
            onPeerStreamDelta: (delta) => {
              const motion = remoteMotions(delta);
              // Only the computer she is on plays it, and it may lack that motion; the reply does not depend on it.
              if (motion) void emitTo("avatar", "assistant-avatar-motion", { id: "remote", kind: "play", ...motion }).catch(() => undefined);
            },
            readRecentHistory: async (conversationId, maxItems) => {
              const live = runtimeReplicaRef.current;
              if (!live) return [];
              const transcript = await live.transcript(conversationId);
              if (!transcript) return [];
              const limit = Math.max(1, Math.min(80, Math.floor(maxItems)));
              return transcriptMessages(transcript.items).slice(-limit).map((message) => ({
                messageId: message.messageId,
                nodeId: message.nodeId,
                role: message.role,
                text: message.text,
                status: message.status,
                createdAt: message.createdAt,
                displayOrdinal: message.displayOrdinal,
                runId: message.runId,
                authorDeviceId: message.authorDeviceId,
                authorDeviceName: message.authorDeviceName,
                executorDeviceId: message.executorDeviceId,
                executorDeviceName: message.executorDeviceName,
              }));
            },
            hostIdentity: identity,
            getPairedDevice: async (deviceId) =>
              (await getNativePairedConversationDevice(deviceId)) ?? undefined,
            listPairedDevices: async () =>
              (await listNativePairedConversationDevices()) ?? [],
            send: async (envelope) => {
              emitE2eEvent("workspace-envelope-trace", {
                direction: "host-to-client",
                payloadKind: envelope.payload.kind,
                phase: "dispatch",
              });
              const liveMeshHost = meshHostRef.current;
              if (!liveMeshHost) throw new Error("Sign in to connect another device.");
              await liveMeshHost.sendConversationWorkspaceEnvelope(envelope);
              emitE2eEvent("workspace-envelope-trace", {
                direction: "host-to-client",
                payloadKind: envelope.payload.kind,
                phase: "accepted",
              });
            },
            maintainHost: nativeAppMaintenance,
            finishHostMaintenance: async (operationId, actor, cancel) => { await nativeAppMaintenance({ action: cancel ? "cancel" : "finalize", operationId }, actor); },
            prepareMessageSpeech: model => nativeTtsRef.current.prepare(model),
            ensureMessageSpeechVoice: (model, install) => ensureHostVoice(model, install),
            controlVoiceCall: async request => {
              const current = nativeVoice.getSnapshot();
              let floor: CallFloor | undefined;
              if (request.action === "start") {
                const main = await desktopWorkspaceControllerRef.current?.ensureAssistantConversation({ select: false });
                if (main?.conversationId !== request.conversationId) throw new VoiceCallFailure("conversation");
                if (current.active && current.sessionId !== request.callId) throw new VoiceCallFailure("busy");
                await nativeVoice.start(request.model, { sessionId: request.callId });
              } else {
                if (current.sessionId !== request.callId || !current.active) return { active: false, pending: false, status: "Call ended" };
                if (request.action === "stop") await nativeVoice.stop();
                else if (request.action === "mute") await nativeVoice.setMuted(request.enabled);
                else {
                  const answer = await controlHermesGateway("voice.session", { action: request.action, session_id: request.callId,
                  ...(request.action === "audio" ? { sequence: request.sequence, pcm: request.pcm }
                    : { enabled: request.enabled, ...(request.text ? { text: request.text } : {}), ...(request.heard ? { heard: request.heard } : {}) }) }) as { floor?: CallFloor; speaking?: boolean };
                  floor = answer.floor;
                  if (answer.speaking && current.conversationId) workspaceHostServiceRef.current?.prepareTurn(current.conversationId);
                }
              }
              const state = nativeVoice.getSnapshot();
              if (state.error) throw voiceCallFailureFromNative(state.error);
              return {
                active: state.active, pending: state.pending, status: state.status,
                ...(state.muted !== undefined ? { muted: state.muted } : {}),
                ...(state.speaker !== undefined ? { speaker: state.speaker } : {}),
                ...(state.startedAt !== undefined ? { startedAt: state.startedAt } : {}),
                ...(floor ? { floor } : {}),
              };
            },
            accountId: authSession?.principalId,
            renderMessageSpeech: (request, text, signal) => renderHostMessageSpeech(request.requestId, text, request.speed, request.model, signal),
            streamCallSpeech: (request, text, signal, onPcm) => streamHostCallSpeech(request.requestId, text, signal, onPcm),
            sendCallSpeech: async (target, frame) => {
              const liveMeshHost = meshHostRef.current;
              if (!liveMeshHost) throw new Error("Sign in to connect another device.");
              await liveMeshHost.sendCallSpeechFrame(target, frame);
            },
            sendMessageSpeech: async (target, binding, bytes, signal) => {
              const liveMeshHost = meshHostRef.current;
              if (!liveMeshHost) throw new Error("Sign in to connect another device.");
              await liveMeshHost.sendMessageSpeech(target, binding, bytes, signal);
            },
            sendMarkdownReport: async (targetDeviceId, request, hostEpoch, signal) => {
              const bytes = await loadNativeReport(request.report);
              if (signal.aborted) throw new Error("Report delivery cancelled.");
              const liveMeshHost = meshHostRef.current;
              if (!liveMeshHost) throw new Error("Sign in to connect another device.");
              await liveMeshHost.sendMarkdownReport(targetDeviceId, { ...request, hostEpoch }, bytes, signal);
            },
            sendToolResultImage: async (targetDeviceId, request, hostEpoch, signal) => {
              const dataUrl = await loadNativeToolResultImage(request.image);
              if (!dataUrl || signal.aborted) throw new Error("Saved result image is unavailable.");
              const liveMeshHost = meshHostRef.current;
              if (!liveMeshHost) throw new Error("Sign in to connect another device.");
              await liveMeshHost.sendToolResultImage(targetDeviceId, { ...request, hostEpoch }, dataUrl, signal);
            },
            sendAgentScreenFrame: (targetDeviceId, frame) => {
              const liveMeshHost = meshHostRef.current;
              return liveMeshHost ? liveMeshHost.sendAgentScreenFrame(targetDeviceId, frame) : Promise.reject(new Error("Sign in to connect another device."));
            },
          },
          readLog: async agent => history ? history.readLog(agent) : [],
        });
        if (cancelled) {
          await assembly.dispose();
          return;
        }
        workspaceHostServiceRef.current = assembly.service;
        workspaceHostProtocolRef.current = assembly.protocol;
        desktopWorkspaceControllerRef.current = assembly.controller;
        // Turns, replies and run states that reach the log from anywhere show as they land.
        const shown = assembly.controller;
        stopLogRefresh = history?.subscribe(() => { void shown.refresh().catch(() => undefined); });
        hostDeviceIdentityRef.current = identity;
        setLocalConversationAssembly(assembly);
        setHostPairingReady(true);
        const liveCall = nativeVoice.getSnapshot();
        void assembly.service.recordUnfinishedVoiceCalls(mainThreadId(DEFAULT_AGENT_ID), liveCall.active ? liveCall.sessionId : undefined)
          .catch(error => console.warn("[Assistant][voice-call] An unfinished call was not closed.", String(error)));
      } catch (error) {
        console.error(
          "[Assistant][Conversation workspace] initialization failed",
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { name: "UnknownError" },
        );
        if (!cancelled) {
          void refreshConversationDiagnostics();
          setHostPairingReady(false);
          setDesktopWorkspaceNotice(workspaceMutationNotice(error, "load"));
        }
      }
    });
    conversationAssemblyLifecycleRef.current = setup;
    return () => {
      cancelled = true;
      workspaceHostServiceRef.current = null;
      workspaceHostProtocolRef.current = null;
      setHistoryReplication(undefined);
      // A draft typed in the last moments is still waiting on its save timer.
      desktopWorkspaceControllerRef.current?.flushDrafts();
      desktopWorkspaceControllerRef.current = null;
      setLocalConversationAssembly(null);
      setHostPairingReady(false);
      conversationAssemblyLifecycleRef.current = conversationAssemblyLifecycleRef.current
        .then(async () => { stopLogRefresh?.(); await assembly?.dispose(); })
        .catch(() => undefined);
    };
  }, [localDeviceId, accountId]);

  const visibleLocalAssembly = localConversationAssembly;
  useEffect(() => {
    if (!localDeviceId) return;
    const personaReadiness = createPresentationPromptReadinessSource();
    const presentationReadiness = createPresentationPromptReadinessSource();
    personaReadinessRef.current = personaReadiness;
    presentationReadinessRef.current = presentationReadiness;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    setDesktopWorkspace(EMPTY_DESKTOP_WORKSPACE);
    if (visibleLocalAssembly && desktopWorkspaceControllerRef.current === visibleLocalAssembly.controller) {
      const { controller, presentation } = visibleLocalAssembly;
      visibleLocalControllerRef.current = controller;
      unsubscribe = controller.subscribe(() => {
        const snapshot = controller.getSnapshot();
        const messages = Object.values(snapshot.projections).flatMap(projection => projection.messages);
        responseSpeechRef.current.observe(messages, speechPreferencesReadyRef.current && ttsSettingsRef.current.autoRead && !nativeVoice.getSnapshot().active,
          Object.values(snapshot.projections).flatMap(projection => projection.streaming));
        const call = nativeVoice.getSnapshot();
        if (call.active && !call.remote && call.conversationId) callSpeech.observe(snapshot.projections[call.conversationId], call.speaker !== false);
        setDesktopWorkspace(snapshot);
      });
      setDesktopWorkspace(controller.getSnapshot());
      setAssistantPresentation(withDesktopPromptReadiness(presentation, presentationReadiness));
      setDesktopWorkspaceReady(true);
      void openDesktopAssistant(false);
    }
    return () => {
      cancelled = true;
      unsubscribe?.();
      visibleLocalControllerRef.current = null;
      personaReadiness.dispose();
      personaReadinessRef.current = null;
      presentationReadiness.dispose();
      presentationReadinessRef.current = null;
      setDesktopWorkspaceReady(false);
      setAssistantPresentation(null);
    };
  }, [localDeviceId, visibleLocalAssembly]);

  useEffect(() => {
    const protocol = visibleLocalAssembly?.protocol;
    if (!protocol) return;
    void protocol.setActivePeerConversation(desktopWorkspace.activeConversationId, openedWorkerThreadId).catch(() => undefined);
  }, [visibleLocalAssembly, desktopWorkspace.activeConversationId, openedWorkerThreadId]);

  const recordLlmSetupLog = useCallback((
    level: "info" | "success" | "error",
    text: string,
    detail: Record<string, unknown> = {},
  ): void => {
    const at = new Date().toISOString();
    const payload = { app: "desktop", level, text, at, ...detail };
    emitE2eEvent("ollama-setup-log", payload);
    if (level === "error") {
      console.error("[Assistant][LLM setup]", text, detail);
    } else {
      console.info("[Assistant][LLM setup]", text, detail);
    }
    setState((current) => addLlmSetupLog(current, level, text, at));
  }, []);

  const recordHermesSetupLog = useCallback((
    level: "info" | "success" | "error",
    text: string,
    detail: Record<string, unknown> = {},
  ): void => {
    const at = new Date().toISOString();
    const payload = { app: "desktop", level, text, at, ...detail };
    emitE2eEvent("hermes-setup-log", payload);
    if (level === "error") {
      console.error("[Assistant][Hermes setup]", text, detail);
    } else {
      console.info("[Assistant][Hermes setup]", text, detail);
    }
    setState((current) => addLlmSetupLog(current, level, text, at));
  }, []);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let active = true;
    void subscribeOllamaProgress((event) => {
      if (!active) {
        return;
      }
      setModelDownload(event);
      const text = formatOllamaProgress(event);
      if (lastProgressLogRef.current === text) {
        return;
      }
      lastProgressLogRef.current = text;
      recordLlmSetupLog("info", text, {
        selectedModel: event.model,
        digest: event.digest ?? null,
        completed: event.completed ?? null,
        total: event.total ?? null,
      });
    }).then((nextUnsubscribe) => {
      if (active) {
        unsubscribe = nextUnsubscribe;
      } else {
        nextUnsubscribe();
      }
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [recordLlmSetupLog]);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let active = true;
    void subscribeHermesProgress((event) => {
      if (!active) {
        return;
      }
      recordHermesSetupLog(event.status, formatHermesProgress(event), {
        step: event.step,
      });
    }).then((nextUnsubscribe) => {
      if (active) {
        unsubscribe = nextUnsubscribe;
      } else {
        nextUnsubscribe();
      }
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [recordHermesSetupLog]);

  useEffect(() => {
    let active = true;
    emitE2eEvent("ui-mounted", { app: "desktop" });
    void refreshOllamaStatus(selectedModelRef.current);
    void refreshHermesStatus();
    const checkForHermesUpdates = () => {
      void ensureHermesAutoUpdate().then(() => {
        if (active) void refreshHermesStatus();
      });
    };
    const initialUpdateCheck = window.setTimeout(checkForHermesUpdates, 5_000);
    const updateInterval = window.setInterval(checkForHermesUpdates, 6 * 60 * 60 * 1000);
    return () => {
      active = false;
      window.clearTimeout(initialUpdateCheck);
      window.clearInterval(updateInterval);
    };
  }, []);

  useEffect(() => {
    if (!meshHost) {
      emitE2eEvent("mesh-unconfigured", { app: "desktop" });
      return undefined;
    }

    emitE2eEvent("mesh-starting", {
      app: "desktop",
      deviceId: meshHost.deviceId,
      scope: "user-device",
      runtime: meshHost.runtime,
    });
    let cancelled = false;
    setMeshStarted(false);
    setMeshStartFailed(false);
    setMeshObservationStartup({ host: meshHost, state: "starting", failure: null });
    setMeshStartupDiagnostic("");
    meshHostRef.current = meshHost;
    meshHost.setModel(selectedModelRef.current);

    const started = desktopMeshLifecycle.then(() => cancelled ? undefined : meshHost.start());
    desktopMeshLifecycle = started.catch(() => undefined);
    void started.then(() => {
      if (cancelled) {
        return;
      }
      setMeshStarted(true);
      setMeshObservationStartup({ host: meshHost, state: "started", failure: null });
      setMeshStartFailed(false);
      setMeshStartupDiagnostic("");
      setMeshStartRetryableBase(true);
      setMeshRetryAllowedAtMs(null);
      emitE2eEvent("mesh-started", { app: "desktop", deviceId: meshHost.deviceId });
    }).catch((error) => {
      if (!cancelled) {
        setMeshStarted(false);
        setMeshStartFailed(true);
        setMeshObservationStartup({ host: meshHost, state: "failed", failure: ownerStartupFailure(error) });
        setMeshStartupDiagnostic(openRtcStartupFailureMessage(error) ?? startupErrorDiagnostic(error));
        setMeshStartRetryableBase(openRtcStartupRetryable(error));
        const retryAllowedAt = openRtcStartupRetryAllowedAtMs(error);
        setMeshRetryAllowedAtMs(retryAllowedAt ?? null);
        setMeshRetryClockMs(Date.now());
        console.error("[Assistant][Device sync] capability activation failed", {
          diagnostic: openRtcStartupFailureMessage(error) ?? startupErrorDiagnostic(error),
          retryable: openRtcStartupRetryable(error),
          retryAllowedAtMs: retryAllowedAt ?? null,
          error: error instanceof Error
            ? { name: error.name, message: error.message, cause: error.cause instanceof Error ? error.cause.message : error.cause }
            : error,
        });
        emitE2eEvent("mesh-error", {
          app: "desktop",
          errorCode: startupErrorCode(error),
          diagnostic: isE2eEnabled() ? startupErrorDiagnostic(error) : undefined,
        });
      }
    });

    return () => {
      cancelled = true;
      setMeshStarted(false);
      meshHostRef.current = null;
      // stop() retires this host's own in-flight start; the next host's start
      // waits for both, so the avenue is fully closed before it is reused.
      const stopped = meshHost.stop().catch(() => undefined);
      desktopMeshLifecycle = Promise.all([started.catch(() => undefined), stopped]).then(() => undefined);
    };
  }, [meshHost]);

  useEffect(() => {
    if (!observeOwner || !authSession) return;
    let cancelled = false;
    const deviceCapabilities = observeDeviceCapabilities(
      meshHost, authSession.principalId, meshObservationOwner, meshObservationStartup,
    );
    void observeAccountMetadata(authSession, observeOwner.expectedAccountEmail).then(account => {
      if (!cancelled) {
        // An optional presentation observer must not disrupt lifecycle ownership.
        try { observeOwner.onObservation({ version: 1, account, deviceCapabilities }); } catch { /* isolated consumer */ }
      }
    });
    return () => { cancelled = true; };
  }, [observeOwner, authSession, meshHost, meshObservationOwner, meshObservationStartup]);

  useEffect(() => () => {
    activePromptRef.current?.controller.abort();
    void harnessRef.current?.stop();
  }, []);

  useEffect(() => {
    let disposed = false;
    let release: (() => void) | undefined;
    let revision = 0;
    const apply = (preferences: { autoResponse: boolean }) => {
      if (disposed) return;
      speechPreferencesReadyRef.current = true;
      ttsSettingsRef.current.autoRead = preferences.autoResponse;
      setTtsAutoRead(preferences.autoResponse);
      if (!preferences.autoResponse) stopSpeaking();
    };
    void subscribeSpeechPreferences(preferences => { revision++; apply(preferences); })
      .then(async stop => {
        if (disposed) { stop(); return; }
        release = stop;
        const current = revision;
        const preferences = await readSpeechPreferences();
        if (current === revision) apply(preferences);
      }).catch(error => { if (!disposed) setTtsState({ phase: "error", message: String(error) }); });
    return () => { disposed = true; speechPreferencesReadyRef.current = false; release?.(); };
  }, []);

  function changeSpeechAutoResponse(enabled: boolean): void {
    void setSpeechAutoResponse(enabled).then(preferences => {
      ttsSettingsRef.current.autoRead = preferences.autoResponse;
      setTtsAutoRead(preferences.autoResponse);
      if (!preferences.autoResponse) stopSpeaking();
    }).catch(error => setTtsState({ phase: "error", message: String(error) }));
  }

  useEffect(() => {
    const engine = ttsEngineRef.current;
    const unsubscribe = engine.subscribe(setTtsState);
    return () => {
      responseSpeechRef.current.stop();
      unsubscribe();
      engine.destroy();
    };
  }, []);

  useEffect(() => {
    if (ttsSettingsRef.current.model !== ttsModel || ttsSettingsRef.current.voice !== ttsVoice
      || ttsSettingsRef.current.speed !== ttsSpeed) stopSpeaking();
    ttsSettingsRef.current = {
      model: ttsModel,
      voice: ttsVoice,
      speed: ttsSpeed,
      autoRead: ttsAutoRead,
    };
    writeStoredText("assistant.tts.model", ttsModel);
    writeStoredText("assistant.tts.voice", ttsVoice);
    writeStoredText("assistant.tts.speed", String(ttsSpeed));

  }, [ttsModel, ttsVoice, ttsSpeed, ttsAutoRead]);

  useEffect(() => {
    if (!meshHost) {
      return;
    }
    setState((current) => projectDesktopUiFromMesh(current, meshSnapshot));
    emitE2eEvent("mesh-snapshot", {
      app: "desktop",
      localDeviceId: meshSnapshot.localDevice.deviceId,
      connectedDevices: meshSnapshot.connectedDevices.map((device) => device.deviceId),
      llmDevices: meshSnapshot.llmDevices.map((device) => device.deviceId),
    });
  }, [meshHost, meshSnapshot]);

  async function refreshOllamaStatus(selectedModel?: string): Promise<void> {
    const requestId = ++ollamaStatusRequestRef.current;
    const requestedModel = selectedModel ?? selectedModelRef.current;
    let status: Awaited<ReturnType<typeof getOllamaStatus>>;
    try {
      status = await getOllamaStatus(selectedModel);
    } catch (error) {
      if (requestId !== ollamaStatusRequestRef.current) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      emitE2eEvent("ollama-status-error", {
        app: "desktop",
        selectedModel: requestedModel,
        message,
      });
      setAssistantSetupError(true);
      meshHostRef.current?.setModel(requestedModel, { llmReady: false, hermesReady: hermesReadyRef.current });
      setState((current) => ({ ...current, ollamaStatus: "missing" }));
      return;
    }
    if (requestId !== ollamaStatusRequestRef.current) {
      return;
    }
    if (!status) {
      meshHostRef.current?.setModel(requestedModel, { llmReady: false, hermesReady: hermesReadyRef.current });
      setState((current) => ({ ...current, ollamaStatus: "missing" }));
      emitE2eEvent("ollama-status", {
        app: "desktop",
        installed: null,
        ready: false,
        selectedModel: requestedModel,
        recommendedModel: requestedModel,
        models: [],
      });
      return;
    }

    selectedModelRef.current = status.selectedModel;
    meshHostRef.current?.setModel(status.selectedModel, { llmReady: status.status === "ready", hermesReady: hermesReadyRef.current });
    emitE2eEvent("ollama-status", {
      app: "desktop",
      installed: status.installed,
      ready: status.status === "ready",
      selectedModel: status.selectedModel,
      recommendedModel: status.recommendedModel,
      models: status.models,
    });
    setState((current) => ({
      ...current,
      selectedModel: status.selectedModel,
      modelProvider: status.provider ?? "ollama",
      systemMemoryGb: status.systemMemoryGb ?? current.systemMemoryGb,
      ollamaStatus: status.status === "ready" ? "ready" : status.installed ? "available" : "missing",
      models: desktopModelCatalog.map((model) => ({
        ...model,
        recommended: model.id === status.recommendedModel,
        available: status.models.includes(model.id),
      })).concat([...new Set([...status.models, status.selectedModel])]
        .filter((model) => !desktopModelCatalog.some((option) => option.id === model))
        .map((model) => ({ id: model, label: model, recommended: false, available: status.models.includes(model), minimumMemoryGb: 0 }))),
    }));

    deviceRuntimeHost.changed();

    if (!isE2eEnabled()) {
      return;
    }

    // Native e2e exercises the same first-open setup actions a user would
    // click. The paired mobile then drives the canonical signed workspace
    // create/join/submit round trip; the desktop does not create a parallel
    // local-only chat run.
    if (status.status !== "ready" && !e2ePrepareStartedRef.current) {
      e2ePrepareStartedRef.current = true;
      void prepareModel(status.selectedModel);
    } else if (status.status === "ready" && !hermesReadyRef.current && !e2eHermesPrepareStartedRef.current) {
      e2eHermesPrepareStartedRef.current = true;
      void prepareHermes();
    }
  }

  function ensureHermesAutoUpdate(): Promise<void> {
    if (hermesAutoUpdateRef.current) return hermesAutoUpdateRef.current;
    const allowManagedUpdates = runtimePreparationPolicy !== "existing_only";
    let task!: Promise<void>;
    task = ensureBundledRuntimeUpdates({
      allowManagedUpdates,
      manageModels: async (command) => {
        const harness = harnessRef.current;
        if (harness?.manageModels) return harness.manageModels(command);
        throw new Error("Hermes model management is unavailable on this computer.");
      },
    }).then((outcome) => {
      if (!allowManagedUpdates) return;
      if (outcome.hermes?.updated) {
        recordHermesSetupLog("success", outcome.hermes.message, { version: outcome.hermes.currentVersion ?? null });
      } else if (outcome.hermes?.deferred) {
        recordHermesSetupLog("info", outcome.hermes.message, { version: outcome.hermes.currentVersion ?? null });
      } else if (outcome.hermesError) {
        // Release-channel blips must not disable an installed agent.
        recordHermesSetupLog("error", `Hermes update check: ${outcome.hermesError}`, {});
      }
      if (outcome.llamacppUpdated) {
        recordHermesSetupLog("info", "Updated the managed llama.cpp engine for this Avatar build.", {});
      }
    }).finally(() => {
      if (hermesAutoUpdateRef.current === task) hermesAutoUpdateRef.current = null;
    });
    hermesAutoUpdateRef.current = task;
    return task;
  }

  async function refreshHermesStatus(): Promise<void> {
    const requestId = ++hermesStatusRequestRef.current;
    try {
      const status = await getHermesStatus();
      if (requestId !== hermesStatusRequestRef.current) {
        return;
      }
      if (!status) {
        hermesReadyRef.current = false;
        meshHostRef.current?.setModel(selectedModelRef.current, { hermesReady: false });
        setState((current) => ({ ...current, hermesStatus: "missing" }));
        emitE2eEvent("hermes-status", {
          app: "desktop",
          installed: null,
          ready: false,
          message: "Native Hermes status is unavailable outside the desktop shell.",
        });
        return;
      }
      hermesReadyRef.current = status.status === "ready";
      meshHostRef.current?.setModel(selectedModelRef.current, { hermesReady: hermesReadyRef.current });
      emitE2eEvent("hermes-status", {
        app: "desktop",
        installed: status.installed,
        ready: hermesReadyRef.current,
        version: status.version ?? null,
        missingSetup: status.missingSetup,
        message: status.message,
      });
      setState((current) => ({
        ...current,
        hermesStatus: status.status === "ready" ? "ready" : status.installed ? "missing" : "missing",
      }));
      if (isE2eEnabled() && state.ollamaStatus === "ready" && !hermesReadyRef.current && !e2eHermesPrepareStartedRef.current) {
        e2eHermesPrepareStartedRef.current = true;
        void prepareHermes();
      }
    } catch (error) {
      if (requestId !== hermesStatusRequestRef.current) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      hermesReadyRef.current = false;
      meshHostRef.current?.setModel(selectedModelRef.current, { hermesReady: false });
      emitE2eEvent("hermes-status-error", { app: "desktop", message });
      setAssistantSetupError(true);
      setState((current) => ({ ...current, hermesStatus: "error" }));
    }
  }

  async function ensureHarnessSession(): Promise<string> {
    const harness = harnessRef.current;
    if (!harness) {
      throw new Error("Hermes harness adapter is unavailable.");
    }
    await harness.start();
    if (!harnessSessionRef.current) {
      harnessSessionRef.current = await harness.createSession({});
    }
    return harnessSessionRef.current;
  }

  async function handleConversationMessage(message: ConversationWireMessage, openRtcSenderDeviceId?: string): Promise<void> {
    const host = meshHostRef.current;
    if (!host) return;
    if (message.type === "workspace") {
      const protocol = workspaceHostProtocolRef.current;
      if (!protocol) {
        console.warn("[Assistant][Conversation workspace] Host protocol is not ready.");
        return;
      }
      const senderDeviceId = message.payload.senderDeviceId;
      const payloadKind = message.payload.payload.kind;
      emitE2eEvent("workspace-envelope-trace", {
        direction: "client-to-host",
        payloadKind,
        phase: "received",
      });
      await protocol.handleEnvelope(message.payload);
      emitE2eEvent("workspace-envelope-trace", {
        direction: "client-to-host",
        payloadKind,
        phase: "handled",
      });
      return;
    }
    if (message.type === "device_enrollment_request") {
      const identity = hostDeviceIdentityRef.current;
      if (!identity) return;
      const hostEpoch = workspaceHostServiceRef.current?.workspaceMetadata?.hostEpoch;
      let response;
      try {
        if (!hostEpoch) throw new Error("Conversation storage is still starting.");
        const enrolled = await admitUserScopedDevice({
          request: message.payload,
          identity,
          hostEpoch,
          harnessAuthorityEpoch: harnessAuthorityEpochRef.current,
        }, { get: getNativePairedConversationDevice, store: pairNativeConversationDevice })
          // A refused device is listed too, so the user can allow it again.
          .finally(async () => setPairedDevices(await listNativePairedConversationDevices() ?? []));
        response = enrolled.response;
        emitE2eEvent("device-enrollment-accepted", {
          app: "desktop",
          clientDeviceId: enrolled.record.deviceId,
          requestId: enrolled.requestId,
          enrollmentEpoch: enrolled.enrollmentEpoch,
          channelId: "assistant.conversation.v1",
          scope: "user-device",
        });
      } catch (error) {
        response = await rejectUserScopedDeviceEnrollment({
          request: message.payload,
          identity,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      await host.sendConversationDeviceEnrollmentResult(response).catch((error) => {
        // OpenRTC remains the sole route-generation and reconnect owner.
        console.warn("[Assistant][Device enrollment] Result delivery failed.", error);
      });
      return;
    }
    if (message.type === "device_enrollment_result") {
      remoteHarnessHostControllerRef.current?.receiveConversationResult(message.payload);
    }
  }

  async function manageLocalModels(command: HermesModelsCommand): Promise<HermesModelsResult> {
    const harness = harnessRef.current;
    if (!harness?.manageModels) throw new Error("Hermes model management is unavailable on this computer.");
    if (command.operation !== "status") return harness.manageModels(command);
    const pending = modelStatusReadRef.current;
    if (pending?.harness === harness) return pending.result;
    // The cloud picker and the local inventory read the same connection status.
    // Share that native call while the separate runtime probes finish.
    const read = { harness, result: harness.manageModels(command) };
    modelStatusReadRef.current = read;
    try {
      return await read.result;
    } finally {
      if (modelStatusReadRef.current === read) modelStatusReadRef.current = undefined;
    }
  }

  function cloudModelAvailability() {
    let models: Promise<HermesModelsResult> | undefined;
    return async (entry: Extract<ModelConfigEntry, { kind: "cloud" }>) => {
      const status = await (models ??= manageLocalModels({ operation: "status" }));
      if (status.status !== "ok" || !status.connections) throw new Error("Hermes model status is unavailable.");
      return status.connections.some(connection => connection.id === entry.provider && connection.configured
        && !["expired", "not_configured", "disconnected"].includes(connection.health));
    };
  }

  function loadLocalTargetCatalog(deviceId: string) {
    return loadLocalModelCatalog({
      deviceId,
      manageModels: harnessRef.current?.manageModels ? manageLocalModels : undefined,
      legacyChatModel: () => selectedModelRef.current,
    });
  }

  async function prepareNativeAssistant(): Promise<void> {
    if (runtimePreparationPolicy === "existing_only") return;
    try {
      const result = await prepareAssistantSetup(readStoredText("assistant.llm.model") || undefined);
      if (!result) return;
      setNativeSetup(result);
      if (result.state === "ready" && result.model) {
        selectedModelRef.current = result.model;
        if (result.verification?.provider === "ollama" || result.verification?.localOllama === true) await refreshOllamaStatus(result.model);
        await refreshHermesStatus();
        await ensureHarnessSession();
      }
    } catch (error) {
      setRuntimePreparationError(error instanceof Error ? error.message : "Setup could not start. Retry setup.");
    }
  }

  useEffect(() => {
    if (runtimePreparationPolicy === "existing_only" || isE2eEnabled()) return;
    let active = true; let unsubscribe: (() => void) | undefined; let stopDownloads: (() => void) | undefined;
    void subscribeComponentDownload(value => { if (active) setComponentDownload(value); }).then(stop => { if (active) stopDownloads = stop; else stop(); });
    const observe = (value: NativeSetupStatus) => {
      if (!active) return;
      setNativeSetup(value);
      if (value.state === "ready") {
        if (value.model) {
          selectedModelRef.current = value.model;
          if (value.verification?.provider === "ollama" || value.verification?.localOllama === true) void refreshOllamaStatus(value.model);
        }
        void refreshHermesStatus();
      }
    };
    void subscribeAssistantSetup(observe).then(stop => { if (active) unsubscribe = stop; else stop(); });
    void getAssistantSetupStatus().then(async value => {
      if (!active || !value) return;
      observe(value);
    }).catch(error => { if (active) setRuntimePreparationError(String(error)); });
    return () => { active = false; unsubscribe?.(); stopDownloads?.(); };
  }, [runtimePreparationPolicy]);

  async function prepareHermes(): Promise<void> {
    if (hermesReadyRef.current) {
      return;
    }
    if (runtimePreparationPolicy === "existing_only") {
      setRuntimePreparationError("This session uses installed runtimes only. Hermes must already be ready.");
      setAssistantSetupError(true);
      return;
    }
    if (prepareHermesTaskRef.current) {
      return prepareHermesTaskRef.current;
    }
    let task!: Promise<void>;
    task = (async () => {
      setAssistantSetupError(false);
      hermesReadyRef.current = false;
      meshHostRef.current?.setModel(selectedModelRef.current, { hermesReady: false });
      setState((current) => ({ ...current, hermesStatus: "installing" }));
      recordHermesSetupLog("info", "Preparing Hermes agent runtime.", {});
      emitE2eEvent("hermes-prepare-starting", { app: "desktop" });
      try {
        await ensureHermesAutoUpdate();
        const status = await installHermes(selectedModelRef.current);
        if (!status || status.status !== "ready") {
          const message = status?.message ?? "Native Hermes setup is unavailable outside the desktop shell.";
          throw new Error(message);
        }
        await ensureHarnessSession();
        hermesReadyRef.current = true;
        meshHostRef.current?.setModel(selectedModelRef.current, { hermesReady: true });
        setState((current) => ({ ...current, hermesStatus: "ready" }));
        recordHermesSetupLog("success", `Hermes ${status.version ?? "runtime"} is ready for agent chat.`, {
          version: status.version ?? null,
        });
        emitE2eEvent("hermes-install-ok", {
          app: "desktop",
          version: status.version ?? null,
        });
        emitE2eEvent("hermes-status", {
          app: "desktop",
          installed: status.installed,
          ready: true,
          version: status.version ?? null,
          missingSetup: status.missingSetup,
          message: status.message,
        });
      } catch (error) {
        hermesReadyRef.current = false;
        meshHostRef.current?.setModel(selectedModelRef.current, { hermesReady: false });
        const message = error instanceof Error ? error.message : String(error);
        recordHermesSetupLog("error", `Hermes setup failed: ${message}`, {});
        emitE2eEvent("hermes-install-error", {
          app: "desktop",
          message,
        });
        setAssistantSetupError(true);
        setState((current) => ({ ...current, hermesStatus: "error" }));
      } finally {
        if (prepareHermesTaskRef.current === task) {
          prepareHermesTaskRef.current = null;
        }
      }
    })();
    prepareHermesTaskRef.current = task;
    return task;
  }

  async function prepareModel(model = state.selectedModel): Promise<void> {
    const targetModel = model;
    const activePrepare = prepareModelTaskRef.current;
    if (activePrepare) {
      if (activePrepare.targetModel === targetModel) {
        return activePrepare.promise;
      }
      pendingPrepareModelRef.current = targetModel;
      return activePrepare.promise.then(async () => {
        if (pendingPrepareModelRef.current !== targetModel) {
          return;
        }
        pendingPrepareModelRef.current = null;
        await prepareModel(targetModel);
      });
    }
    let prepare!: Promise<void>;
    prepare = (async () => {
      setAssistantSetupError(false);
      meshHostRef.current?.setModel(targetModel, { llmReady: false, hermesReady: hermesReadyRef.current });
      setState((current) => ({ ...current, ollamaStatus: "installing" }));
      recordLlmSetupLog("info", state.modelProvider === "external"
        ? `Preparing ${targetModel}. Checking the local model server.`
        : `Preparing ${targetModel}. Checking Ollama and local model inventory.`, {
        selectedModel: targetModel,
      });
      emitE2eEvent("ollama-prepare-starting", {
        app: "desktop",
        selectedModel: targetModel,
      });
      let stage: "status" | "install" | "pull" | "refresh" = "status";
      try {
        const status = await getOllamaStatus(targetModel);
        if (selectedModelRef.current !== targetModel) {
          return;
        }
        if (runtimePreparationPolicy === "existing_only" && status?.status !== "ready") {
          const message = "This session uses installed models only. The selected model must already be ready.";
          setRuntimePreparationError(message);
          throw new Error(message);
        }
        if (!status) {
          recordLlmSetupLog("info", "Native Ollama status is unavailable outside the desktop shell.", {
            selectedModel: targetModel,
          });
        } else if (status.status === "ready") {
          recordLlmSetupLog("success", `${targetModel} is already installed and ready.`, {
            selectedModel: targetModel,
          });
          await refreshOllamaStatus(targetModel);
          await prepareHermes();
          return;
        } else if (status.provider === "external") {
          throw new Error("Start the configured local model server and verify its /v1/models endpoint. See docs/local-models.md for Bonsai 2 setup.");
        } else if (!status.installed) {
          stage = "install";
          recordLlmSetupLog("info", "Installing Ollama with the native platform installer. This can take a few minutes.", {
            selectedModel: targetModel,
          });
          emitE2eEvent("ollama-install-starting", {
            app: "desktop",
            selectedModel: targetModel,
          });
          await installOllama();
          if (selectedModelRef.current !== targetModel) {
            return;
          }
          recordLlmSetupLog("success", "Ollama install command completed.", {
            selectedModel: targetModel,
          });
          emitE2eEvent("ollama-install-ok", {
            app: "desktop",
            selectedModel: targetModel,
          });
        } else {
          recordLlmSetupLog("success", "Ollama is installed; preparing the selected model.", {
            selectedModel: targetModel,
          });
        }
        if (!status?.serverReachable) await startOllama();
        stage = "pull";
        recordLlmSetupLog("info", `Pulling ${targetModel} through Ollama. Large models may take several minutes.`, {
          selectedModel: targetModel,
        });
        lastProgressLogRef.current = null;
        emitE2eEvent("ollama-pull-starting", {
          app: "desktop",
          selectedModel: targetModel,
        });
        await pullOllamaModel(targetModel);
        if (selectedModelRef.current !== targetModel) {
          return;
        }
        recordLlmSetupLog("success", `${targetModel} pull completed. Verifying readiness.`, {
          selectedModel: targetModel,
        });
        emitE2eEvent("ollama-pull-ok", {
          app: "desktop",
          selectedModel: targetModel,
        });
        stage = "refresh";
        await refreshOllamaStatus(targetModel);
        recordLlmSetupLog("success", `${targetModel} is ready for local chat and mesh requests.`, {
          selectedModel: targetModel,
        });
        await prepareHermes();
      } catch (error) {
        if (selectedModelRef.current === targetModel) {
          meshHostRef.current?.setModel(targetModel, { llmReady: false, hermesReady: hermesReadyRef.current });
        }
        const message = error instanceof Error ? error.message : String(error);
        recordLlmSetupLog("error", `${state.modelProvider === "external" ? "Local model server" : "Ollama"} ${stage} failed: ${message}`, {
          selectedModel: targetModel,
        });
        const errorKind = stage === "install" ? "ollama-install-error" : stage === "pull" ? "ollama-pull-error" : "ollama-prepare-error";
        emitE2eEvent(errorKind, {
          app: "desktop",
          selectedModel: targetModel,
          stage,
          message,
        });
        setAssistantSetupError(true);
        setState((current) => ({ ...current, hermesStatus: "error" }));
      } finally {
        if (prepareModelTaskRef.current?.promise === prepare) {
          prepareModelTaskRef.current = null;
        }
      }
    })();
    prepareModelTaskRef.current = { targetModel, promise: prepare };
    return prepare;
  }

  function sendPrompt(text: string): void {
    if (state.ollamaStatus !== "ready" || state.hermesStatus !== "ready") {
      return;
    }
    queueDesktopPrompt(state.selectedModel, text);
  }

  function queueDesktopPrompt(model: string, text: string): void {
    setState((current) => addUserMessage(current, text));
    setPendingPromptCount((count) => count + 1);
    window.setTimeout(() => {
      void runDesktopPrompt(model, text).finally(() => {
        setPendingPromptCount((count) => Math.max(0, count - 1));
      });
    }, 0);
  }

  function sendDesktopPrompt(model: string, text: string): void {
    queueDesktopPrompt(model, text);
  }

  async function runDesktopPrompt(model: string, text: string): Promise<void> {
    const requestId = crypto.randomUUID();
    const messageId = `assistant-${requestId}`;
    const controller = new AbortController();
    activePromptRef.current = { requestId, controller };
    setState((current) => addStreamingAssistantMessage(current, messageId));
    const speechMessage = (reply: string, final = false): import("@assistant/core/conversation").CanonicalConversationMessage => ({
      messageId, conversationId: "local", messageOrdinal: conversationMessageOrdinalSchema.parse("1"), role: "assistant", authorDeviceId: null,
      commandId: null, runId: requestId, status: final ? "final" : "streaming", text: reply, finishReason: final ? "stop" : null,
      createdAt: new Date().toISOString(), finalizedAt: final ? new Date().toISOString() : null, parts: [],
    });
    responseSpeechRef.current.observe([speechMessage("")], ttsSettingsRef.current.autoRead);
    try {
      const sessionId = await ensureHarnessSession();
      let completedText = "";
      let completedMetrics: import("@assistant/core/conversation").ReplyMetrics | undefined;
      for await (const event of harnessRef.current!.prompt(
        sessionId,
        { text, requestId },
        controller.signal
      )) {
        if (event.kind === "message" && event.text) {
          completedText += event.text;
          setState((current) => appendStreamingAssistantText(current, messageId, event.text));
          responseSpeechRef.current.observe([speechMessage(completedText)], ttsSettingsRef.current.autoRead);
        } else if (event.kind === "complete") {
          if (event.text) {
            const tail = event.text.startsWith(completedText) ? event.text.slice(completedText.length) : "";
            completedText = event.text;
            if (tail) setState((current) => appendStreamingAssistantText(current, messageId, tail));
            responseSpeechRef.current.observe([speechMessage(completedText)], ttsSettingsRef.current.autoRead);
          }
          if (event.metrics) {
            const { tokensPerSecond, outputTokens, inputTokens, durationMs } = event.metrics;
            completedMetrics = {
              ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            };
          }
        } else if (event.kind === "permission") {
          setApprovals((current) => [...current, {
            id: event.permissionRequestId,
            title: "Avatar requests permission",
            detail: permissionDetail(event.payload),
            optionId: permissionAllowOption(event.payload),
            allowSession: permissionOptionIds(event.payload).includes("allow_session"),
            allowAlways: permissionOptionIds(event.payload).includes("allow_always")
          }]);
        }
      }
      setState((current) => finishStreamingAssistantMessage(
        current,
        messageId,
        "Avatar returned an empty response.",
        {
          executorDeviceName: localDisplayNameRef.current,
          route: `${localDisplayNameRef.current} · ${state.modelProvider} · ${model}`,
          ...(completedMetrics ? { metrics: completedMetrics } : {}),
        },
      ));
      responseSpeechRef.current.observe([speechMessage(completedText, true)], ttsSettingsRef.current.autoRead);
      emitE2eEvent("desktop-chat-ok", {
        app: "desktop",
        selectedModel: model,
        runtime: "hermes",
        reply: completedText,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emitE2eEvent("desktop-chat-error", {
        app: "desktop",
        selectedModel: model,
        message,
      });
      responseSpeechRef.current.stop();
      setState((current) => finishStreamingAssistantMessage(current, messageId, message));
    } finally {
      if (activePromptRef.current?.requestId === requestId) {
        activePromptRef.current = null;
      }
    }
  }

  function cancelPrompt(): void {
    activePromptRef.current?.controller.abort();
  }

  function returnToDesktopChat(): void {
    if (desktopWorkspace.activeConversationId) {
      setPrimaryView("chat");
      return;
    }
    void openDesktopAssistant();
  }

  async function openDesktopAssistant(activateChat = true): Promise<void> {
    if (activateChat) setPrimaryView("chat");
    const sequence = ++modeSelectionRef.current;
    try {
      const controller = visibleLocalControllerRef.current;
      if (!controller) { pendingAssistantSelectionRef.current = sequence; return; }
      pendingAssistantSelectionRef.current = undefined;
      const { conversationId } = await controller.ensureAssistantConversation({ select: false });
      if (sequence !== modeSelectionRef.current) return;
      await controller.selectConversation(conversationId);
      setDesktopWorkspaceNotice(undefined);
    } catch (error) {
      setDesktopWorkspaceNotice(workspaceMutationNotice(error, "create"));
    }
  }

  async function runMemoryControl(request: MemoryControlRequest): Promise<void> {
    const controller = desktopWorkspaceControllerRef.current;
    if (!controller) {
      setMemoryError("Avatar memory is not ready.");
      return;
    }
    setMemoryLoading(true);
    setMemoryError(undefined);
    try {
      const result = await controller.controlMemory(request);
      setMemoryStatus(result.status);
      if (request.kind === "list" || request.kind === "search" || request.kind === "inspect") {
        setMemoryRecords(result.records);
      } else {
        const refreshed = await controller.controlMemory({ kind: "list", limit: 50 });
        setMemoryStatus(refreshed.status);
        setMemoryRecords(refreshed.records);
      }
      if (request.kind === "correct") {
        setMemoryEditingId(undefined);
        setMemoryCorrection("");
      }
      if (request.kind === "forget") setMemoryForgetId(undefined);
    } catch {
      setMemoryError("The memory operation could not be completed.");
    } finally {
      setMemoryLoading(false);
    }
  }

  async function openAssistantMemory(): Promise<void> {
    setMemoryOpen(true);
    setMemoryRecords([]);
    setMemoryQuery("");
    setMemoryError(undefined);
    setMemoryEditingId(undefined);
    setMemoryForgetId(undefined);
    const controller = desktopWorkspaceControllerRef.current;
    if (!controller) {
      setMemoryError("Avatar memory is not ready.");
      return;
    }
    setMemoryLoading(true);
    try {
      const status = await controller.getMemoryStatus();
      setMemoryStatus(status);
      const result = await controller.controlMemory({ kind: "list", limit: 50 });
      setMemoryStatus(result.status);
      setMemoryRecords(result.records);
    } catch {
      setMemoryStatus(undefined);
      setMemoryError("Avatar memory is not available yet.");
    } finally {
      setMemoryLoading(false);
    }
  }

  /**
   * Typed prompts are turns in the thread's log; the executor admits them from there. Rejects when the turn was not
   * recorded, so the composer keeps the text.
   */
  async function sendDesktopConversationPrompt(text: string): Promise<void> {
    try {
      const controller = visibleLocalControllerRef.current;
      if (!controller) throw new Error("Wait for the selected conversation workspace to finish loading.");
      characterPresenceRef.current?.used();
      await controller.sendPrompt(text);
    } catch (error) {
      setDesktopWorkspaceNotice(workspaceMutationNotice(error, "send"));
      throw error;
    }
  }

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void subscribeHermesGatewayEvents((event) => {
      // Levels go straight to the call meter; they change no voice state.
      if (!active || event.type === "voice.level") return;
      if (event.type === "voice.barge_in") {
        // The speaker is told with its own audio reply, once it knows what was heard.
        // Here only the rest of that reply is cancelled. The call goes on.
        const call = nativeVoice.getSnapshot();
        const controller = desktopWorkspaceControllerRef.current;
        if (event.sessionId !== call.sessionId || !call.conversationId || !controller) return;
        const run = findCancellableConversationRun(controller.getSnapshot().projections[call.conversationId]?.runs ?? []);
        if (run?.state === "running" || run?.state === "queued") void controller.cancelRun(call.conversationId, run.runId).catch(error => {
          setDesktopWorkspaceNotice(workspaceMutationNotice(error, "cancel"));
        });
        return;
      }
      voiceProjection.applyGatewayEvent(event, nativeVoice.getSnapshot().sessionId ?? voiceCaptureRef.current?.sessionId);
      nativeVoice.applyEvent(event);
      if (!nativeVoice.getSnapshot().active) workspaceHostProtocolRef.current?.releaseVoiceCall(event.sessionId);
      if (event.type === "gateway.disconnected") {
        voiceCaptureRef.current = null;
        setHermesFeatureStatuses((current) => current.map((item) => item.feature === "wake_word"
          ? { ...item, running: false } : item));
      } else if (event.type === "gateway.connected" && wakeProfileRef.current) {
        const profileId = wakeProfileRef.current;
        void controlHermesGateway("wake.start", {
          surface: "gui", persist: false, client_capture: false, profile: profileId,
        }).catch((error) => {
          if (active) setWakeEvent({ message: error instanceof Error ? error.message : String(error) });
        });
      } else if (event.type === "wake.detected" && wakeProfileRef.current && !voiceCaptureRef.current && !nativeVoice.getSnapshot().active) {
        const controller = desktopWorkspaceControllerRef.current;
        if (!controller) return;
        const profileId = wakeProfileRef.current;
        const sessionId = crypto.randomUUID();
        setWakeEvent({});
        voiceCaptureRef.current = { sessionId, conversationId: null };
        void controller.ensureAssistantConversation({ select: false }).then(({ conversationId }) => {
          if (!active || voiceCaptureRef.current?.sessionId !== sessionId) return;
          voiceCaptureRef.current = { sessionId, conversationId };
          return controlHermesGateway("voice.record", {
            action: "start", session_id: sessionId, profile: profileId,
          });
        }).catch((error) => {
          if (voiceCaptureRef.current?.sessionId === sessionId) {
            voiceCaptureRef.current = null;
            voiceProjection.clearCaptureEvidence(sessionId);
            if (active) setWakeEvent({ message: error instanceof Error ? error.message : String(error) });
          }
          void controlHermesGateway("wake.resume", { profile: profileId }).catch(() => undefined);
        });
      } else if (event.type === "voice.partial") {
        const text = typeof event.payload?.text === "string" ? event.payload.text.trim() : "";
        if (event.sessionId && text) workspaceHostProtocolRef.current?.voiceCallPartial(event.sessionId, text);
      } else if (event.type === "voice.transcript") {
        if (event.sessionId) workspaceHostProtocolRef.current?.voiceCallPartial(event.sessionId, "");
        const capture = voiceCaptureRef.current;
        if (!capture || event.sessionId !== capture.sessionId) return;
        voiceCaptureRef.current = null;
        const text = typeof event.payload?.text === "string" ? event.payload.text.trim() : "";
        if (!text || event.payload?.stop_phrase === true) return;
        characterPresenceRef.current?.used();
        void desktopWorkspaceControllerRef.current?.sendPrompt(text, capture.conversationId)
          .catch((error) => {
            if (active) setDesktopWorkspaceNotice(workspaceMutationNotice(error, "send"));
          });
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const localWakeProfileIds = meshHost
    ? Object.values(harnessFleet.harnesses)
      .filter((harness) => harness.hostDeviceId === meshHost.deviceId && harness.features.includes("wake_word"))
      .map((harness) => harness.profileId)
      .join("\0")
    : "";

  useEffect(() => {
    if (state.hermesStatus !== "ready") {
      restoredWakeProfileRef.current = null;
      return;
    }
    if (!meshHost || restoredWakeProfileRef.current) return;
    const profiles = localWakeProfileIds ? localWakeProfileIds.split("\0") : [];
    if (!profiles.length) return;
    restoredWakeProfileRef.current = "checking";
    let active = true;
    void (async () => {
      for (const profileId of profiles) {
        const raw = await probeHermesGateway("wake.status", { surface: "gui", profile: profileId });
        if (!raw || typeof raw !== "object") continue;
        const wake = raw as Record<string, unknown>;
        if (wake.enabled !== true || wake.available !== true || wake.capture !== "local") continue;
        if (!active) return;
        await controlHermesGateway("wake.start", {
          surface: "gui", persist: false, client_capture: false, profile: profileId,
        });
        if (active) wakeProfileRef.current = profileId;
        break;
      }
      if (active) restoredWakeProfileRef.current = "checked";
    })().catch(() => {
      if (active) restoredWakeProfileRef.current = "checked";
    });
    return () => {
      active = false;
      if (restoredWakeProfileRef.current === "checking") restoredWakeProfileRef.current = null;
    };
  }, [state.hermesStatus, meshHost?.deviceId, localWakeProfileIds]);

  async function retryDesktopConversationMessage(messageId: string): Promise<void> {
    const controller = visibleLocalControllerRef.current;
    const conversationId = desktopWorkspace.activeConversationId;
    const projection = conversationId ? desktopWorkspace.projections[conversationId] : undefined;
    const failedRun = projection?.runs.find((run) => run.assistantMessageId === messageId);
    if (!controller || !conversationId || !failedRun) {
      setDesktopWorkspaceNotice(workspaceMutationNotice(
        new Error("The failed response is unavailable."), "send",
      ));
      throw new Error("The failed response is unavailable.");
    }
    try {
      await controller.retryPrompt(failedRun.userMessageId, conversationId);
    } catch (error) {
      setDesktopWorkspaceNotice(workspaceMutationNotice(error, "send"));
      throw error;
    }
  }

  // A removal is one signed event on the thread; every device drops the message.
  async function deleteDesktopConversationMessages(conversationId: string, messageIds: string[]): Promise<void> {
    if (!historyReplication) return;
    try {
      await historyReplication.store.removeMessages(conversationId, messageIds);
      historyReplication.notifyChanged();
      void workspaceHostProtocolRef.current?.replicaLocalCommitted().catch(() => undefined);
    } catch (error) {
      setDesktopWorkspaceNotice(workspaceMutationNotice(error));
    }
  }

  function cancelDesktopConversationPrompt(): void {
    const controller = visibleLocalControllerRef.current;
    // Stop must target the opened worker thread when one is on screen; the
    // main Avatar timeline is not the Research/Builder run the person sees.
    const targetConversationId = openedWorkerThreadId ?? desktopWorkspace.activeConversationId;
    const active = targetConversationId
      ? desktopWorkspace.projections[targetConversationId]
      : undefined;
    const run = findCancellableConversationRun(active?.runs ?? []);
    if (!controller || !targetConversationId || !run) {
      return;
    }
    void controller.cancelRun(targetConversationId, run.runId).catch((error) => {
      setDesktopWorkspaceNotice(workspaceMutationNotice(error, "cancel"));
    });
  }

  async function speakMessage(messageId: string, text: string, automatic = false): Promise<void> {
    if (automatic && nativeVoice.getSnapshot().active) return;
    if (!automatic) {
      if (nativeVoice.getSnapshot().active) { await nativeVoice.stop(); if (nativeVoice.getSnapshot().active) return; }
      responseSpeechRef.current.stop();
    }
    setSpeakingMessageId(messageId);
    try {
      await ttsEngineRef.current.play(
        text,
        ttsSettingsRef.current.voice,
        ttsSettingsRef.current.speed,
        ttsSettingsRef.current.model,
        automatic,
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setState((current) => addSystemMessage(
          current,
          "Speech playback failed. Open Avatar settings to try again.",
        ));
      }
      if (automatic) throw error;
    } finally {
      setSpeakingMessageId((current) => current === messageId ? undefined : current);
    }
  }

  function stopSpeaking(): void {
    responseSpeechRef.current.stop();
    setSpeakingMessageId(undefined);
    void ttsEngineRef.current.stop().catch(error => setTtsState({ phase: "error", message: String(error) }));
  }

  async function decideApproval(id: string, choice: ApprovalChoice): Promise<void> {
    const allow = choice !== "deny_once";
    const approval = [...approvals, ...workspaceApprovals, ...selfConfigApprovals].find((candidate) => candidate.id === id);
    if (!approval) throw new Error("The permission is no longer available.");
    if (approval.kind === "self-config") {
      // Once the request also shows on other devices, one register settles whichever answer came first.
      if (Object.values(desktopWorkspace.projections).some(({ approvals: shared, runs }) => shared.some(row =>
        row.permissionRequestId === id && row.status === "pending"
        && runs.some(run => run.runId === row.runId && run.state === "running")))) {
        const controller = visibleLocalControllerRef.current;
        if (!controller) throw new Error("The permission owner is unavailable.");
        await controller.decideApproval(id, allow ? "allow_once" : "deny_once");
      } else if (!await decideNativeSelfConfigApproval(id.slice(SELF_CONFIG_APPROVAL_PREFIX.length), allow)) {
        throw new Error("The configuration approval service is unavailable.");
      }
      setSelfConfigApprovals((current) => current.filter((candidate) => candidate.id !== id));
      return;
    }
    if (approval?.kind === "workspace") {
      const controller = visibleLocalControllerRef.current;
      if (!controller) throw new Error("The permission owner is unavailable.");
      await controller.decideApproval(id.slice("workspace:".length), choice);
      return;
    }
    if (approval?.kind === "fabric" && approval.approvalSubjectDigest) {
      if (!await decideNativeFabricApproval(approval.approvalSubjectDigest, allow)) {
        throw new Error("Fabric approval service is unavailable.");
      }
      announcedFabricApprovalsRef.current.delete(approval.approvalSubjectDigest);
      setApprovals((current) => current.filter((candidate) => candidate.id !== id));
      return;
    }
    const optionId = !allow ? undefined : choice === "allow_once" ? approval.optionId : choice;
    const harness = harnessRef.current;
    if (!harness) throw new Error("The permission owner is unavailable.");
    await harness.respondToPermission(id, {
      outcome: optionId ? "selected" : "cancelled",
      optionId
    });
    setApprovals((current) => current.filter((approval) => approval.id !== id));
  }

  function setModel(model: string): void {
    if (companionEnabled) return;
    modelSelectionTaskRef.current = modelSelectionTaskRef.current.catch(() => undefined).then(async () => {
      if (model === selectedModelRef.current) return;
      if (activePromptRef.current || workspaceHostServiceRef.current?.hasPendingRuns()) {
        throw new Error("Wait for the current reply before changing the host model.");
      }
      const status = await getOllamaStatus(model);
      if (status?.status === "ready" && hermesReadyRef.current) {
        // A ready model must also become Hermes' active provider immediately.
        // The host gateway and remote clients may run before another chat turn.
        await activateHostModel(model);
        await refreshOllamaStatus(model);
        return;
      }
      await harnessRef.current?.stop();
      harnessSessionRef.current = null;
      selectedModelRef.current = model;
      writeStoredText("assistant.llm.model", model);
      meshHostRef.current?.setModel(model, { llmReady: false, hermesReady: hermesReadyRef.current });
      setState((current) => ({ ...current, selectedModel: model, ollamaStatus: "checking" }));
      await refreshOllamaStatus(model);
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      recordHermesSetupLog("error", `Could not change the host model: ${message}`, {});
      setAssistantSetupError(true);
    });
  }

  async function activateHostModel(model: string): Promise<void> {
    const previous = selectedModelRef.current;
    if (model === previous) return;
    if (activePromptRef.current || workspaceHostServiceRef.current?.hasPendingRuns()) {
      throw new Error("Wait for the current reply before changing the host model.");
    }
    const harness = harnessRef.current;
    if (!harness) throw new Error("Hermes harness is unavailable on this host.");
    await harness.stop();
    harnessSessionRef.current = null;
    selectedModelRef.current = model;
    try {
      await harness.start();
    } catch (error) {
      selectedModelRef.current = previous;
      await harness.start().catch(() => undefined);
      throw error;
    }
    writeStoredText("assistant.llm.model", model);
    meshHostRef.current?.setModel(model, { llmReady: true, hermesReady: true });
    setState((current) => ({ ...current, selectedModel: model, ollamaStatus: "ready", hermesStatus: "ready" }));
  }

  async function revokeAuthorizedDevice(deviceId: string): Promise<void> {
    const revokedAt = new Date().toISOString();
    if (!await revokeNativeConversationDevice(deviceId, revokedAt)) {
      throw new Error("The durable pairing repository is unavailable.");
    }
    setPairedDevices(await listNativePairedConversationDevices() ?? []);
  }

  async function restoreAuthorizedDevice(deviceId: string, expectedRevokedAt: string): Promise<void> {
    if (!await restoreNativeConversationDevice(deviceId, expectedRevokedAt)) {
      setPairedDevices(await listNativePairedConversationDevices() ?? []);
      throw new Error("Device access changed or could not be saved. Close this dialog and try again.");
    }
    setPairedDevices(await listNativePairedConversationDevices() ?? []);
  }

  async function removeOfflineDevice(deviceId: string): Promise<void> {
    const trimmed = deviceId.trim();
    const currentSnapshot = meshHostRef.current?.getSnapshot() ?? meshSnapshot;
    if (!trimmed || trimmed === localDeviceId || trimmed === currentSnapshot.localDevice.deviceId) {
      throw new Error("This computer cannot be removed.");
    }
    const accountDevice = currentSnapshot.accountDevices?.find(
      (device) => device.deviceId === trimmed || device.openRtcDeviceId === trimmed,
    );
    const candidateIds = new Set<string>([trimmed]);
    if (accountDevice) {
      candidateIds.add(accountDevice.deviceId);
      candidateIds.add(accountDevice.openRtcDeviceId);
    }
    const isConnected = currentSnapshot.connectedDevices.some(
      (device) => candidateIds.has(device.deviceId),
    );
    if (isConnected || accountDevice?.online) {
      throw new Error("Only offline devices can be removed.");
    }
    // Removing forgets the device on this computer only. OpenRTC keeps owning
    // its presence, so it reappears and enrolls again when it next connects.
    rememberForgottenDevices([...candidateIds]);
    const pairedIds = [...new Set(
      pairedDevices
        .filter((device) => candidateIds.has(device.deviceId))
        .map((device) => device.deviceId),
    )];
    for (const id of pairedIds) {
      await removeNativeConversationDevice(id);
    }
    const remainingPaired = await listNativePairedConversationDevices();
    if (pairedIds.length > 0 && remainingPaired === null) {
      throw new Error("The durable pairing repository is unavailable.");
    }
    if (remainingPaired !== null) {
      setPairedDevices(remainingPaired);
      if (pairedIds.some((id) => remainingPaired.some((device) => device.deviceId === id))) {
        throw new Error("Offline device could not be removed from this computer.");
      }
    } else {
      setPairedDevices([]);
    }
  }

  async function refreshConversationDiagnostics(): Promise<void> {
    setDiagnosticsLoading(true);
    setDiagnosticsError("");
    try {
      const diagnostics = await getNativeConversationWorkspaceDiagnostics();
      if (!diagnostics) {
        throw new Error("native diagnostics unavailable");
      }
      setConversationDiagnostics(parseConversationWorkspaceDiagnostics(diagnostics));
    } catch {
      setDiagnosticsError(conversationDiagnosticsFailureMessage("load"));
    } finally {
      setDiagnosticsLoading(false);
    }
  }

  async function retryConversationWritableStorage(): Promise<void> {
    setDiagnosticsRecovering(true);
    setDiagnosticsError("");
    try {
      const result = await retryNativeConversationWritableStorage();
      if (!result?.writable) {
        setDiagnosticsError(conversationDiagnosticsFailureMessage("recover"));
      }
      await refreshConversationDiagnostics();
    } catch {
      setDiagnosticsError(conversationDiagnosticsFailureMessage("recover"));
    } finally {
      setDiagnosticsRecovering(false);
    }
  }

  function exportConversationDiagnostics(): void {
    setDiagnosticsExporting(true);
    setDiagnosticsError("");
    try {
      if (!conversationDiagnostics) throw new Error("diagnostics unavailable");
      const contents = serializeConversationWorkspaceDiagnostics(conversationDiagnostics);
      const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "assistant-conversation-diagnostics.json";
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      setDiagnosticsError(conversationDiagnosticsFailureMessage("export"));
    } finally {
      setDiagnosticsExporting(false);
    }
  }

  const setupInFlight = nativeSetup?.state === "running" || state.hermesStatus === "installing";
  const modelConversationId = desktopWorkspace.activeConversationId ?? DEFAULT_AGENT_ID;
  type RouteReadiness = { conversationId: string; store: DesktopHistoryReplication; state: "ready" | "legacy" | "missing" | "error" };
  const [routeReadiness, setRouteReadiness] = useState<RouteReadiness>();
  // A call always runs on Avatar, so its Start gate reads Avatar's route, not the visible pane's.
  const [callRouteReadiness, setCallRouteReadiness] = useState<RouteReadiness>();
  /** Keeps `setReadiness` current with the route `conversationId` resolves to on this computer. */
  const watchRouteReadiness = (replication: DesktopHistoryReplication, conversationId: string,
    setReadiness: Dispatch<SetStateAction<RouteReadiness | undefined>>): (() => void) => {
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      let inventory: Promise<DeviceView> | undefined;
      const report = (result: RouteReadiness["state"]) => {
        if (current !== revision) return;
        setReadiness(previous => previous?.store === replication
          && previous.conversationId === conversationId && previous.state === result
          ? previous : { conversationId, store: replication, state: result });
      };
      // A remote executor resolves its own inventory. A client-only Mac
      // must not require the Windows model to exist on this computer.
      void replication.hasRemoteExecutor(conversationId).then(remote => remote ? true : resolveModelRoute({
        store: replication.store,
        conversationId,
        resolveLocal: async entry => entry.deviceId === localDeviceId
          ? resolveLocalModel(await (inventory ??= readLocalDeviceViewRef.current()), entry.engine, entry.model)
          : undefined,
        // Same candidates a message routes to, without taking a memory sample.
        dynamicEntries: async () => localDeviceId ? curatedChatEntries(localDeviceId, await (inventory ??= readLocalDeviceViewRef.current())) : [],
        ownModel: () => readOwnChatModelRef.current(inventory ??= readLocalDeviceViewRef.current()),
        canUseCloud: cloudModelAvailability(),
      }).then(Boolean)).then(route => report(route ? "ready" : "legacy"), error => {
        report(error instanceof ModelRouteUnavailableError ? "missing" : "error");
      });
    };
    refresh();
    const unsubscribe = replication.subscribe(refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => { ++revision; unsubscribe(); window.clearInterval(timer); };
  };
  useEffect(() => {
    if (!historyReplication || state.hermesStatus !== "ready") return;
    return watchRouteReadiness(historyReplication, modelConversationId, setRouteReadiness);
  }, [historyReplication, localDeviceId, modelConversationId, meshSnapshot.applicationRouteRevision, state.hermesStatus, nativeSetup?.state, primaryView]);
  useEffect(() => {
    if (!historyReplication || state.hermesStatus !== "ready") return;
    return watchRouteReadiness(historyReplication, DEFAULT_AGENT_ID, setCallRouteReadiness);
  }, [historyReplication, localDeviceId, meshSnapshot.applicationRouteRevision, state.hermesStatus, nativeSetup?.state, primaryView]);
  const routeStatus = routeReadiness?.store === historyReplication && routeReadiness?.conversationId === modelConversationId
    ? routeReadiness?.state : undefined;
  const legacyModel = !historyReplication || routeStatus === "legacy";
  const modelReady = routeStatus === "ready" || (legacyModel
    && (nativeSetup?.state === "ready" || companionEnabled || state.ollamaStatus === "ready"));
  const modelChecking = (Boolean(historyReplication) && !routeStatus) || (legacyModel && !modelReady && state.ollamaStatus === "checking");
  const modelInstalling = legacyModel && !modelReady && state.ollamaStatus === "installing";
  const ready = modelReady && state.hermesStatus === "ready" && !setupInFlight;
  const callRouteStatus = callRouteReadiness?.store === historyReplication && callRouteReadiness?.conversationId === DEFAULT_AGENT_ID
    ? callRouteReadiness?.state : undefined;
  const callModelReady = callRouteStatus === "ready" || ((!historyReplication || callRouteStatus === "legacy")
    && (nativeSetup?.state === "ready" || companionEnabled || state.ollamaStatus === "ready"));
  const voiceReady = callModelReady && state.hermesStatus === "ready" && !setupInFlight;
  const chatReady = ready;
  const onboarding = useOnboarding({
    hermesReady: state.hermesStatus === "ready",
    modelReady,
    setupRunning: setupInFlight,
    setupError: nativeSetup?.state === "error" || Boolean(runtimePreparationError),
    disabled: !isTauriEnvironment() || isE2eEnabled(),
  });
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    void emitTo({ kind: "Any" }, setupVisibilityEvent, onboarding.active).catch(() => undefined);
  }, [onboarding.active]);
  useEffect(() => {
    if (!isTauriEnvironment() || !harnessRef.current?.manageModels) {
      setProviderRecoveryNotice(undefined);
      return;
    }
    let active = true;
    const refresh = () => {
      void manageLocalModels({ operation: "status" }).then(result => {
        if (!active) return;
        const recovery = primaryProviderRecovery(result);
        setProviderRecoveryNotice(recovery ? providerRecoveryMessage(recovery) : undefined);
      }).catch(() => { if (active) setProviderRecoveryNotice(undefined); });
    };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [state.hermesStatus, nativeSetup?.state, primaryView]);

  const activeWorkspaceProjection = desktopWorkspace.activeConversationId
    ? desktopWorkspace.projections[desktopWorkspace.activeConversationId]
    : undefined;
  const cancelTargetProjection = (openedWorkerThreadId
    ? desktopWorkspace.projections[openedWorkerThreadId]
    : undefined) ?? activeWorkspaceProjection;
  const activeWorkspaceRuns = activeWorkspaceProjection?.runs ?? [];
  const cancelTargetRuns = cancelTargetProjection?.runs ?? [];
  const taskOwnersOnline = new Set(meshSnapshot.connectedDevices.map(device => device.deviceId));
  const activeRuns = (row: ConversationWorkspaceClientSnapshot["projections"][string]) =>
    row.runs.filter(run => {
      const key = staleTaskKey(row, run, localDeviceId, taskOwnersOnline, Date.now());
      if (key) {
        try { if (localStorage.getItem(key) === "dismissed") return false; } catch { /* stay busy */ }
      }
      return conversationBusy({ runs: [run], streaming: [] });
    });
  const foregroundWork = pendingPromptCount > 0 || nativeVoiceState.active || nativeVoiceState.pending ||
    Object.values(desktopWorkspace.projections).some(row => activeRuns(row).length > 0 || row.streaming.length > 0 || row.approvals.some(openApproval));
  useEffect(() => {
    if (foregroundWork && isTauriEnvironment()) {
      void invoke("assistant_desktop_activity_mark", { source: "foreground" }).catch(() => {});
    }
  }, [foregroundWork]);
  const workspaceBusy = activeWorkspaceProjection ? conversationBusy(activeWorkspaceProjection) : false;
  const cancelTargetBusy = cancelTargetProjection ? conversationBusy(cancelTargetProjection) : false;
  const fabricApprovalWatchActive = hasActiveFabricTool(Object.values(desktopWorkspace.projections));
  useEffect(() => {
    if (!fabricApprovalWatchActive) return;
    let stopped = false;
    async function poll() {
      try {
        const pending = await listNativeFabricPendingApprovals();
        if (!pending || stopped) return;
        for (const approval of pending) {
          if (announcedFabricApprovalsRef.current.has(approval.subjectDigest)) continue;
          announcedFabricApprovalsRef.current.add(approval.subjectDigest);
          const id = `fabric:${approval.subjectDigest}`;
          setApprovals((current) => current.some((item) => item.id === id) ? current : [...current, {
            id,
            kind: "fabric",
            approvalSubjectDigest: approval.subjectDigest,
            title: "Tool approval",
            detail: `Allow ${approval.toolId} once?`,
          }]);
        }
      } catch {
        // Fabric may be unavailable while the harness starts.
      }
    }
    const interval = window.setInterval(() => void poll(), 500);
    void poll();
    return () => {
      stopped = true;
      window.clearInterval(interval);
    };
  }, [fabricApprovalWatchActive]);

  // `avatar` holds an agent's configuration change until the owner answers.
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let stopped = false;
    async function poll() {
      try {
        const pending = await listNativeSelfConfigApprovals();
        if (!pending || stopped) return;
        setSelfConfigApprovals((current) => {
          const next = pending.map(selfConfigApproval);
          return next.length === current.length && next.every((row, index) => row.id === current[index]?.id)
            ? current : next;
        });
        await workspaceHostServiceRef.current?.syncHostApprovals(heldSelfConfigApprovals(pending), async (id, allow) => {
          if (!await decideNativeSelfConfigApproval(id.slice(SELF_CONFIG_APPROVAL_PREFIX.length), allow)) throw new Error("This approval is no longer available.");
        });
      } catch {
        // The host may still be starting.
      }
    }
    const interval = window.setInterval(() => void poll(), 1000);
    void poll();
    return () => {
      stopped = true;
      window.clearInterval(interval);
    };
  }, []);

  async function refreshFabricStatus(): Promise<void> {
    try {
      setFabricStatus(await getNativeFabricStatus());
    } catch {
      setFabricStatus(null);
    }
  }
  const visibleHermesScreenFrame = isAgentScreenFrameVisible(
    hermesScreenFrame,
    desktopWorkspace.activeConversationId,
    activeWorkspaceRuns,
  )
    ? hermesScreenFrame : undefined;
  useEffect(() => {
    if (hermesScreenFrame && hermesScreenFrame.conversationId !== desktopWorkspace.activeConversationId) {
      setHermesScreenFrame(undefined);
    }
  }, [desktopWorkspace.activeConversationId, hermesScreenFrame]);
  const workspaceMessages: ConversationPanelMessage[] = activeWorkspaceProjection
    ? visibleConversationMessages(activeWorkspaceProjection.messages, activeWorkspaceProjection.runs).map((message) => {
        const settled = message.status === "final" || message.status === "error" || message.status === "cancelled";
        const streaming = settled ? undefined : activeWorkspaceProjection.streaming.find(
          (candidate) => candidate.messageId === message.messageId,
        );
        return {
          id: message.messageId, historyOrdinal: message.messageOrdinal, createdAt: message.createdAt,
          role: message.role,
          text: streaming?.text || message.text,
          parts: streaming?.parts.length ? streaming.parts : message.parts,
          status: streaming ? "streaming" : message.status === "queued" ? "pending" : message.status,
        };
      })
    : [];
  const visibleConversationId = activeWorkspaceProjection?.conversation.conversationId;
  const profileTemplates = useProfileTemplates(historyReplication);
  const modelConfigs = useModelConfigs(historyReplication);
  const showChatDiagnostics = useSyncExternalStore(subscribeChatDiagnostics, getChatDiagnosticsPreference);
  const connectedDeviceIds = useMemo(
    () => new Set(meshSnapshot.connectedDevices.map(device => device.deviceId)),
    [meshSnapshot.connectedDevices],
  );
  const resolveProfileDiagnostics = useCallback((profileId?: string) => resolveChatDiagnostics({
    profileId: profileId ?? visibleConversationId ?? DEFAULT_AGENT_ID,
    profileTemplates,
    modelConfigs,
    localDeviceId,
    localDisplayName,
    connectedDeviceIds,
    deviceName: deviceId => {
      if (deviceId === localDeviceId) return localDisplayName;
      return meshSnapshot.accountDevices?.find(device => device.deviceId === deviceId)?.displayName
        ?? settingsDevices.find(device => device.id === deviceId)?.name;
    },
    fallbackEngine: state.modelProvider,
    fallbackModel: state.selectedModel,
  }), [visibleConversationId, profileTemplates, modelConfigs, localDeviceId, localDisplayName, connectedDeviceIds, meshSnapshot.accountDevices, settingsDevices, state.modelProvider, state.selectedModel]);
  const activeChatDiagnostics = useMemo(
    () => resolveProfileDiagnostics(visibleConversationId ?? DEFAULT_AGENT_ID),
    [resolveProfileDiagnostics, visibleConversationId],
  );
  const replicatedTranscript = useReplicatedTranscript(historyReplication, visibleConversationId);
  const activeWorkspaceConversation = activeWorkspaceProjection?.conversation;
  const visibleTranscript = replicatedTranscript && replicatedTranscript.conversationId === visibleConversationId
    ? replicatedTranscript : undefined;
  const workers = useMemo(() => collectWorkers({
    parentId: visibleConversationId,
    projections: desktopWorkspace.projections,
    attribution: backgroundProfiles,
    parentMessages: visibleTranscript ? transcriptMessages(visibleTranscript.items) : activeWorkspaceProjection?.messages,
  }), [visibleConversationId, desktopWorkspace.projections, backgroundProfiles, visibleTranscript, activeWorkspaceProjection?.messages]);
  useEffect(() => {
    if (desktopWorkspaceReady && ready) setRuntimePreparationError(undefined);
    personaReadinessRef.current?.update(projectDesktopPromptReadiness({workspaceReady: desktopWorkspaceReady, runtimeReady: ready, runtimeLoading: state.hermesStatus === "checking" || setupInFlight || modelChecking || modelInstalling}));
    presentationReadinessRef.current?.update(projectDesktopPromptReadiness({
      workspaceReady: desktopWorkspaceReady, runtimeReady: chatReady,
      runtimeLoading: state.hermesStatus === "checking" || setupInFlight || modelChecking || modelInstalling,
      archived: Boolean(activeWorkspaceConversation?.archivedAt),
    }));
  }, [desktopWorkspaceReady, ready, chatReady, state.hermesStatus, setupInFlight, modelChecking, modelInstalling, activeWorkspaceConversation?.archivedAt]);
  const queuedWorkspaceConversationIds = new Set(
    desktopWorkspace.outbox
      .filter((record) => record.state !== "failed")
      .map((record) => record.conversationId),
  );
  const failedWorkspaceConversationIds = new Set(
    desktopWorkspace.outbox
      .filter((record) => record.state === "failed")
      .map((record) => record.conversationId),
  );

  async function refreshDesktopHarnessTasks(): Promise<void> {
    if (!hermesManagementRef.current) return;
    const harnesses = selectedHarnessId
      ? [harnessFleet.harnesses[selectedHarnessId]].filter((value): value is HarnessDescriptor => Boolean(value))
      : Object.values(harnessFleet.harnesses);
    setHarnessTasksBusy(true);
    setHarnessTasksError("");
    try {
      const jobs = (await Promise.all(harnesses.map(async (harness) => {
        const target = await managementForDesktopHarness(harness);
        return target.management.listJobs(target.profileId);
      }))).flat();
      setHarnessFleet((current) => ({
        ...current,
        jobs: selectedHarnessId
          ? { ...current.jobs, ...Object.fromEntries(jobs.map((job) => [job.jobId, job])) }
          : Object.fromEntries(jobs.map((job) => [job.jobId, job])),
      }));
    } catch (error) {
      setHarnessTasksError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessTasksBusy(false);
    }
  }

  async function mutateDesktopHarnessTask(action: "run" | "pause" | "resume", jobId: string, revision: number): Promise<void> {
    const harness = harnessFleet.harnesses[harnessFleet.jobs[jobId]?.harnessId ?? ""];
    if (!harness) return;
    setHarnessTasksBusy(true);
    setHarnessTasksError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const job = action === "run"
        ? await management.runJob(profileId, jobId, revision)
        : action === "pause"
          ? await management.pauseJob(profileId, jobId, revision)
          : await management.resumeJob(profileId, jobId, revision);
      setHarnessFleet((current) => ({ ...current, jobs: { ...current.jobs, [job.jobId]: job } }));
    } catch (error) {
      setHarnessTasksError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessTasksBusy(false);
    }
  }

  async function migrateDesktopHarnessTask(jobId: string, targetHarnessId: string): Promise<void> {
    const coordinator = jobMigrationCoordinatorRef.current;
    const source = harnessFleet.jobs[jobId];
    const sourceHarness = source ? harnessFleet.harnesses[source.harnessId] : undefined;
    const target = harnessFleet.harnesses[targetHarnessId];
    const management = hermesManagementRef.current;
    if (!coordinator || !source || !sourceHarness || !target || !management) return;
    setHarnessTasksBusy(true);
    setHarnessTasksError("");
    try {
      const migration = await coordinator.migrate({
        migrationId: `migration-${crypto.randomUUID()}`,
        sourceHarnessId: sourceHarness.harnessId,
        sourceProfileId: sourceHarness.profileId,
        sourceJobId: source.jobId,
        expectedSourceRevision: source.revision,
        targetHostDeviceId: target.hostDeviceId,
        targetHarnessId: target.harnessId,
        targetProfileId: target.profileId,
        targetAuthorityEpoch: target.authorityEpoch,
      });
      const jobs = (await Promise.all(Object.values(harnessFleet.harnesses).map(async (harness) => {
        const targetManagement = await managementForDesktopHarness(harness);
        return targetManagement.management.listJobs(targetManagement.profileId);
      }))).flat();
      setHarnessFleet((current) => ({
        ...current,
        jobs: Object.fromEntries(jobs.map((job) => [job.jobId, job])),
        migrations: { ...current.migrations, [migration.migrationId]: migration },
      }));
    } catch (error) {
      setHarnessTasksError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessTasksBusy(false);
    }
  }

  async function createDesktopHarnessTask(): Promise<void> {
    const harness = selectedHarnessId ? harnessFleet.harnesses[selectedHarnessId] : undefined;
    if (!harness || !newHarnessTaskName.trim() || !newHarnessTaskPrompt.trim() || !newHarnessTaskSchedule.trim()) return;
    setHarnessTasksBusy(true);
    setHarnessTasksError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const job = await management.createJob(profileId, {
        name: newHarnessTaskName.trim(),
        prompt: newHarnessTaskPrompt.trim(),
        schedule: newHarnessTaskSchedule.trim(),
        enabled: true,
      });
      try {
        await reserveAccountAutomation({ automationId: job.jobId, alwaysOn: false });
      } catch (error) {
        await management.deleteJob(profileId, job.jobId, job.revision).catch(() => undefined);
        throw error;
      }
      setHarnessFleet((current) => ({ ...current, jobs: { ...current.jobs, [job.jobId]: job } }));
      setCreateHarnessTaskOpen(false);
      setNewHarnessTaskName("");
      setNewHarnessTaskPrompt("");
      setNewHarnessTaskSchedule("0 9 * * *");
    } catch (error) {
      setHarnessTasksError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessTasksBusy(false);
    }
  }

  async function managementForDesktopHarness(harness: HarnessDescriptor): Promise<{
    management: HermesManagementAdapter;
    profileId: string;
  }> {
    const local = hermesManagementRef.current;
    if (!meshHost || harness.hostDeviceId === meshHost.deviceId) {
      if (!local) throw new Error("Hermes management is unavailable on this device.");
      return { management: local, profileId: harness.profileId };
    }
    const controller = remoteHarnessHostControllerRef.current;
    const rpc = harnessRpcClientRef.current;
    if (!controller || !rpc) throw new Error("The remote Hermes host is not ready.");
    const route = await controller.routeForHarness(
      harness.hostDeviceId,
      harness.harnessId,
      harness.authorityEpoch,
    );
    return {
      management: new RemoteHermesManagementAdapter({ rpc, route, profileId: harness.profileId }),
      profileId: harness.profileId,
    };
  }

  /** This computer's Hermes profile operations. Agents are replicated templates; only the model choice reaches Hermes here. */
  async function avatarCharacters() {
    return (await localProfileOps()).avatarCharacters();
  }
  /** A local replica write notifies no subscriber: apply it to Hermes here and tell the other computers. */
  async function avatarCharacterChanged() {
    reconcileProfilesRef.current();
    await workspaceHostProtocolRef.current?.replicaLocalCommitted();
  }
  async function localProfileOps(): Promise<ProfileOps> {
    const management = hermesManagementRef.current;
    if (!management || !harnessRef.current) throw new Error("Hermes is not ready on this computer.");
    return createNativeProfileOps(harnessRef.current, management);
  }

  async function remoteProfileModelOps(hostId: string, profileId: string): Promise<Pick<ProfileOps, "read" | "modelStatus" | "configureModel">> {
    const controller = remoteHarnessHostControllerRef.current;
    const rpc = harnessRpcClientRef.current;
    if (!controller || !rpc) throw new Error("The remote Hermes host is not ready.");
    const route = await controller.routeForHarness(hostId, createHarnessId(hostId, profileId));
    const management = new RemoteHermesManagementAdapter({ rpc, route, profileId });
    return {
      read: id => management.readEditableProfile(id),
      modelStatus: id => management.modelStatus(id),
      configureModel: async (id, provider, model, revision) => {
        await management.configureModel(id, provider, model, revision);
      },
    };
  }

  async function saveDesktopHarnessTask(): Promise<void> {
    const draft = editHarnessTask;
    const harness = draft ? harnessFleet.harnesses[draft.job.harnessId] : undefined;
    if (!draft || !harness || !draft.name.trim() || (!hermesJobHasNonPromptSource(draft.job) && !draft.prompt.trim()) || !draft.schedule.trim()) return;
    setHarnessTasksBusy(true);
    setHarnessTasksError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const job = await management.updateJob(profileId, draft.job.jobId, draft.job.revision, {
        name: draft.name.trim(),
        ...(hermesJobHasNonPromptSource(draft.job) ? {} : { prompt: draft.prompt.trim() }),
        schedule: draft.schedule.trim(),
        timezone: draft.job.schedule.timezone,
      });
      setHarnessFleet((current) => ({ ...current, jobs: { ...current.jobs, [job.jobId]: job } }));
      setEditHarnessTask(undefined);
    } catch (error) {
      try {
        const { management, profileId } = await managementForDesktopHarness(harness);
        const canonical = await management.getJob(profileId, draft.job.jobId);
        setHarnessFleet((current) => ({ ...current, jobs: { ...current.jobs, [canonical.jobId]: canonical } }));
        setEditHarnessTask((current) => current ? { ...current, job: canonical } : current);
      } catch {
        // Keep the user's draft even if canonical readback is temporarily unavailable.
      }
      setHarnessTasksError(`${error instanceof Error ? error.message : String(error)} Your edit is still open; review and retry it against the latest task.`);
    } finally {
      setHarnessTasksBusy(false);
    }
  }

  async function removeDesktopHarnessTask(): Promise<void> {
    const job = deleteHarnessTask;
    const harness = job ? harnessFleet.harnesses[job.harnessId] : undefined;
    if (!job || !harness) return;
    setHarnessTasksBusy(true);
    setHarnessTasksError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      await management.deleteJob(profileId, job.jobId, job.revision);
      await releaseAccountAutomation(job.jobId).catch(() => undefined);
      setHarnessFleet((current) => {
        const jobs = { ...current.jobs };
        delete jobs[job.jobId];
        return { ...current, jobs };
      });
      setDeleteHarnessTask(undefined);
    } catch (error) {
      setHarnessTasksError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessTasksBusy(false);
    }
  }

  async function refreshDesktopHarnessSettings(harnessId = selectedHarnessId): Promise<void> {
    const harness = harnessId ? harnessFleet.harnesses[harnessId] : undefined;
    if (!harness) return;
    setHarnessSettingsBusy(true);
    setHarnessSettingsError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const [features, profiles] = await withSettingsDeadline(Promise.all([
        management.featureStatus(profileId),
        management.listProfiles(),
      ]), 20_000);
      setHermesFeatureStatuses(features);
      if (meshHost && harness.hostDeviceId === meshHost.deviceId) voiceProjection.applyFeatureStatuses(features);
      setHermesProfiles(profiles);
    } catch (error) {
      setHarnessSettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessSettingsBusy(false);
    }
  }

  async function refreshDesktopHarnessModel(harnessId = selectedHarnessId): Promise<void> {
    const harness = harnessId ? harnessFleet.harnesses[harnessId] : undefined;
    if (!harness) return;
    setHarnessModelStatus(undefined);
    setHarnessModelBusy(true);
    setHarnessModelError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const status = await withSettingsDeadline(management.modelStatus(profileId), 10_000);
      setHarnessModelStatus({ harnessId: harness.harnessId, status });
    } catch (error) {
      setHarnessModelError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessModelBusy(false);
    }
  }

  async function configureDesktopHarnessModel(model: string): Promise<void> {
    const harness = selectedHarnessId ? harnessFleet.harnesses[selectedHarnessId] : undefined;
    const current = harnessModelStatus && harnessModelStatus.harnessId === selectedHarnessId ? harnessModelStatus.status : undefined;
    if (!harness || !current || current.selectedModel === model) return;
    setHarnessModelBusy(true);
    setHarnessModelError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const status = await management.configureModel(profileId, current.selection?.connectionId ?? current.provider, model, current.profileRevision ?? "");
      if (harness.hostDeviceId === localDeviceId) void publishProfileChangeRef.current?.(profileId);
      setHarnessModelStatus({ harnessId: harness.harnessId, status });
      setHarnessFleet((fleet) => ({
        ...fleet,
        harnesses: {
          ...fleet.harnesses,
          [harness.harnessId]: { ...fleet.harnesses[harness.harnessId]!, modelLabel: status.selectedModel },
        },
      }));
    } catch (error) {
      setHarnessModelError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessModelBusy(false);
    }
  }

  function closeComputerUsePermissions(): void {
    computerUsePermissionsFlowRef.current += 1;
    setComputerUsePermissionsOpen(false);
  }

  function openComputerUsePermissions(harnessId = selectedHarnessId): void {
    if (!harnessId || !harnessFleet.harnesses[harnessId]) return;
    computerUsePermissionsFlowRef.current += 1;
    setComputerUsePermissionsHarnessId(harnessId);
    setComputerUsePermissionsPhase("idle");
    setComputerUsePermissionsError("");
    setComputerUsePermissionsOpen(true);
  }

  async function requestComputerUsePermissions(): Promise<void> {
    const harness = computerUsePermissionsHarnessId ? harnessFleet.harnesses[computerUsePermissionsHarnessId] : undefined;
    if (!harness) return;
    const flow = ++computerUsePermissionsFlowRef.current;
    setComputerUsePermissionsPhase("requesting");
    setComputerUsePermissionsError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      await authorizeAccountCapability("computer.use");
      const next = await management.configureFeature(profileId, "computer_use", { requestPermissions: true });
      if (flow !== computerUsePermissionsFlowRef.current) return;
      setHermesFeatureStatuses((current) => current.map((item) => item.feature === next.feature ? next : item));
      if (next.running || next.configuration?.ready === true) {
        setComputerUsePermissionsPhase("ready");
        return;
      }
      setComputerUsePermissionsPhase("waiting");
      // Hermes starts the CuaDriver grant as a background action. Wait for the
      // actual TCC status, which changes only after the user enables both rows.
      while (flow === computerUsePermissionsFlowRef.current) {
        await new Promise((resolve) => window.setTimeout(resolve, 1_000));
        if (flow !== computerUsePermissionsFlowRef.current) return;
        const status = (await management.featureStatus(profileId)).find((item) => item.feature === "computer_use");
        if (flow !== computerUsePermissionsFlowRef.current) return;
        if (status) {
          setHermesFeatureStatuses((current) => current.map((item) => item.feature === status.feature ? status : item));
          if (status.running || status.configuration?.ready === true) {
            setComputerUsePermissionsPhase("ready");
            return;
          }
        }
      }
    } catch (error) {
      if (flow === computerUsePermissionsFlowRef.current) {
        setComputerUsePermissionsError(error instanceof Error ? error.message : String(error));
        setComputerUsePermissionsPhase("incomplete");
      }
    }
  }

  async function chooseHermesWorkspace(): Promise<void> {
    setHermesWorkspaceBusy(true);
    setHermesWorkspaceError("");
    try {
      const selected = await chooseNativeHermesWorkspace();
      if (selected !== null) setHermesWorkspace(selected);
    } catch (error) {
      setHermesWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setHermesWorkspaceBusy(false);
    }
  }

  async function clearHermesWorkspace(): Promise<void> {
    setHermesWorkspaceBusy(true);
    setHermesWorkspaceError("");
    try {
      await clearNativeHermesWorkspace();
      setHermesWorkspace(null);
    } catch (error) {
      setHermesWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setHermesWorkspaceBusy(false);
    }
  }

  async function configureComputerUse(enabled: boolean): Promise<void> {
    const harness = selectedHarnessId ? harnessFleet.harnesses[selectedHarnessId] : undefined;
    if (!harness) return;
    setHarnessSettingsBusy(true);
    setHarnessSettingsError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      if (enabled) await authorizeAccountCapability("computer.use");
      const next = await management.configureFeature(profileId, "computer_use", { enabled });
      setHermesFeatureStatuses((current) => current.map((item) => item.feature === next.feature ? next : item));
      if (enabled && next.configuration?.installed === true && next.configuration?.canGrant === true && !next.running) {
        openComputerUsePermissions(harness.harnessId);
      }
    } catch (error) {
      setHarnessSettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessSettingsBusy(false);
    }
  }

  async function configureVoiceWake(feature: "voice_mode" | "wake_word", enabled: boolean): Promise<void> {
    const harness = selectedHarnessId ? harnessFleet.harnesses[selectedHarnessId] : undefined;
    if (!harness || !meshHost || harness.hostDeviceId !== meshHost.deviceId) return;
    setHarnessSettingsBusy(true);
    setHarnessSettingsError("");
    try {
      const { management, profileId } = await managementForDesktopHarness(harness);
      const next = await management.configureFeature(profileId, feature, { enabled });
      if (feature === "wake_word") wakeProfileRef.current = enabled ? profileId : null;
      if (feature === "voice_mode" && !enabled) wakeProfileRef.current = null;
      setHermesFeatureStatuses((current) => current.map((item) => item.feature === next.feature ? next : item));
      await refreshDesktopHarnessSettings(harness.harnessId);
    } catch (error) {
      setHarnessSettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      setHarnessSettingsBusy(false);
    }
  }

  useEffect(() => {
    if (primaryView !== "settings" || !selectedHarnessId || !harnessFleet.harnesses[selectedHarnessId]) return;
    void refreshDesktopHarnessModel(selectedHarnessId);
  }, [primaryView, selectedHarnessId, harnessFleet.harnesses]);

  const welcomeConversation = assistantMode && !onboarding.active && desktopWorkspaceReady
    && (!activeWorkspaceProjection || activeWorkspaceProjection.messages.length === 0);
  const selectedHarnessModel = harnessModelStatus && harnessModelStatus.harnessId === selectedHarnessId
    ? harnessModelStatus.status
    : undefined;
  const workspaceApprovals: PendingApproval[] = Object.values(desktopWorkspace.projections)
    .flatMap((projection) => projection.approvals.filter((approval) =>
      projection.runs.some((run) => run.runId === approval.runId && run.state === "running")))
    .filter(openApproval)
    // This computer asks with the self-configuration card, which shows more than the shared one.
    .filter((approval) => !approval.permissionRequestId.startsWith(SELF_CONFIG_APPROVAL_PREFIX))
    .map((approval) => ({
      id: `workspace:${approval.permissionRequestId}`,
      kind: "workspace",
      title: approval.title,
      detail: approval.description,
      command: approval.command,
      allowSession: approval.allowSession,
      allowAlways: approval.allowAlways,
      decisionRecorded: approval.status !== "pending",
      savedChoice: recordedApprovalChoice(approval.status),
    }));
  // The Assistant's and each agent's thread take prompts; a task thread is Hermes' own work.
  const promptableThread = Boolean(activeWorkspaceConversation && !activeWorkspaceConversation.conversationId.includes(":task:"));
  const activeApprovalMessages = useMemo(() => {
    if (visibleTranscript) {
      return transcriptMessages(
        withLiveReplies(visibleTranscript.items, activeWorkspaceProjection?.streaming ?? []),
      );
    }
    return desktopWorkspaceReady ? workspaceMessages : state.messages;
  }, [visibleTranscript, activeWorkspaceProjection?.streaming, desktopWorkspaceReady, workspaceMessages, state.messages]);
  const pendingApprovalPrompt = useMemo(
    () => findLatestPendingApprovalPrompt(activeApprovalMessages),
    [activeApprovalMessages],
  );
  const visibleApprovalPrompt = pendingApprovalPrompt
    && promptableThread
    && !activeWorkspaceConversation?.archivedAt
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
  const respondToApprovalPrompt = async (messageId: string, responseText: string) => {
    dismissApprovalPrompt(messageId);
    const controller = visibleLocalControllerRef.current;
    const conversationId = activeWorkspaceConversation?.conversationId;
    if (chatReady && desktopWorkspaceReady && controller && conversationId && !activeWorkspaceConversation.archivedAt) {
      try {
        await sendDesktopConversationPrompt(responseText);
        return;
      } catch {
        // Fall through to preserving the response in the composer draft.
      }
    }
    if (controller && conversationId) {
      controller.setDraft(conversationId, responseText);
    }
  };
  const liveChatApprovals = <ApprovalCenter approvals={[...workspaceApprovals, ...approvals, ...selfConfigApprovals]} onDecision={decideApproval} onApprovalSettings={openApprovalSettings} />;
  const chatApprovals = <>
    {liveChatApprovals}
    {visibleApprovalPrompt ? (
      <DockedApprovalPrompt
        key={visibleApprovalPrompt.messageId}
        prompt={visibleApprovalPrompt.prompt}
        onRespond={(text) => respondToApprovalPrompt(visibleApprovalPrompt.messageId, text)}
        onDismiss={() => dismissApprovalPrompt(visibleApprovalPrompt.messageId)}
      />
    ) : null}
  </>;
  const conversationOpening = ready && !promptableThread;
  const chatComposer = <PromptComposer
    replication={historyReplication}
    agentId={visibleConversationId}
    opening={conversationOpening}
    minimal
    busy={desktopWorkspaceReady ? (cancelTargetBusy || workspaceBusy) : pendingPromptCount > 0}
    canCancel={desktopWorkspaceReady
      ? (cancelTargetBusy || workspaceBusy) && Boolean(findCancellableConversationRun(cancelTargetRuns))
      : pendingPromptCount > 0}
    ready={chatReady && !activeWorkspaceConversation?.archivedAt && promptableThread}
    closed={Boolean(activeWorkspaceConversation?.archivedAt) || !promptableThread}
    draft={desktopWorkspaceReady && desktopWorkspace.activeConversationId
      ? desktopWorkspace.drafts[desktopWorkspace.activeConversationId] ?? ""
      : undefined}
    onDraftChange={desktopWorkspaceReady && desktopWorkspace.activeConversationId
      ? (draft) => {
          visibleLocalControllerRef.current?.setDraft(desktopWorkspace.activeConversationId!, draft);
          if (chatReady) prepareTypedTurn(desktopWorkspace.activeConversationId!, draft);
        }
      : undefined}
    onSend={sendDesktopConversationPrompt}
    onCancel={cancelDesktopConversationPrompt}
    onVoiceStart={stopSpeaking}
    wakeEvent={wakeEvent}
    nativeVoice={isTauriEnvironment() ? { active: nativeVoiceState.active, pending: nativeVoiceState.pending, error: localVoiceError(nativeVoiceState.error),
      toggle: () => nativeVoiceState.active ? nativeVoice.stop() : nativeVoice.start(ttsModel === "pocket" ? "pocket" : "omnivoice") } : undefined}
    providerError={providerRecoveryNotice}
    onFixProvider={providerRecoveryNotice ? openModelAccountSettings : undefined}
  />;

  const liveReply = useLiveReplyDiagnostics({
    runs: showChatDiagnostics ? activeWorkspaceProjection?.runs : undefined,
    streaming: showChatDiagnostics ? activeWorkspaceProjection?.streaming : undefined,
    routes: liveRunRoutes,
    fallbackRoute: [activeChatDiagnostics.hostName, activeChatDiagnostics.engineModel].filter(Boolean).join(" · ") || undefined,
  });
  const latestReply = !showChatDiagnostics ? undefined : liveReply ?? latestReplyDiagnostics(visibleTranscript
    ? (transcriptMessages(visibleTranscript.items) as unknown as ReplicatedMessageLike[]).map(toBeautifulMessage)
    : desktopWorkspaceReady ? workspaceMessages : state.messages);
  const historyComposer = showChatDiagnostics ? <>
    <ChatDiagnosticsBar {...activeChatDiagnostics} reply={latestReply} className="mb-2" />
    {chatComposer}
  </> : chatComposer;

  const displayStatus = assistantDisplayStatus({ state, modelReady, modelChecking, preparing: setupInFlight || modelInstalling, running: workspaceBusy || pendingPromptCount > 0, error: routeStatus === "error" || (legacyModel && !modelReady && (assistantSetupError || nativeSetup?.state === "error")) });
  const statusLabel = conversationOpening && displayStatus === "ready" ? "Starting" : { starting: "Starting", setup: "Set up", installing: "Installing", ready: "Ready", running: "Running", error: "Needs attention" }[displayStatus];
  // `avatar ui …` runs these with the values of the latest render.
  const composerReady = chatReady && !activeWorkspaceConversation?.archivedAt && promptableThread;
  const ctlUiHostRef = useRef<CtlUiHost | undefined>(undefined);
  ctlUiHostRef.current = {
    state: () => ({
      view: primaryView,
      settingsSection: settingsSection?.id ?? null,
      localDeviceId: localDeviceId ?? null,
      status: displayStatus,
      statusLabel,
      hermes: state.hermesStatus,
      ollama: state.ollamaStatus,
      setup: nativeSetup?.state ?? null,
      setupInFlight,
      modelRoute: historyReplication ? routeStatus ?? "checking" : "legacy",
      modelReady,
      composer: { ready: composerReady, opening: conversationOpening, busy: workspaceBusy || pendingPromptCount > 0 },
      // Why the status says Running: runs the log still holds open, and replies still streaming.
      busy: {
        openRuns: activeWorkspaceRuns.filter(run => conversationBusy({ runs: [run], streaming: [] })),
        streaming: activeWorkspaceProjection?.streaming ?? [],
        pendingPrompts: pendingPromptCount,
      },
      onboarding: { active: onboarding.active, step: onboarding.step ?? null, index: onboarding.index, total: onboarding.total, canContinue: onboarding.canContinue },
      activeConversationId: desktopWorkspace.activeConversationId ?? null,
      openedWorkerThreadId: openedWorkerThreadId ?? null,
      notice: desktopWorkspaceNotice ?? null,
      providerRecovery: providerRecoveryNotice ?? null,
    }),
    actions: () => ({
      "view.open": {
        describe: "Show a page. args: {\"view\": \"chat\"|\"devices\"|\"account\"|\"settings\", \"section\"?: settings section id}",
        run: args => {
          const { view, section: requested } = (args ?? {}) as { view?: DesktopNavigationView; section?: string };
          if (!view || !["chat", "devices", "account", "settings"].includes(view)) throw new Error("view must be chat, devices, account or settings.");
          const section = requested ?? (view === "devices" || view === "account" ? view : undefined);
          if (section) setSettingsSection(current => ({ id: section, revision: (current?.revision ?? 0) + 1 }));
          setPrimaryView(view);
          return { view, section: section ?? null };
        },
      },
      "prompt.send": {
        describe: "Send a message in the open conversation, as the message box does. args: {\"text\": string}",
        run: async args => {
          const text = typeof (args as { text?: unknown } | null)?.text === "string" ? (args as { text: string }).text.trim() : "";
          if (!text) throw new Error("args.text must be a non-empty string.");
          if (!composerReady) throw new Error(`The message box is read-only (status ${displayStatus}, model route ${routeStatus ?? "checking"}). Run \`avatar ui state\` for details.`);
          await sendDesktopConversationPrompt(text);
          return { sent: true, conversationId: desktopWorkspace.activeConversationId ?? null };
        },
      },
      "prompt.cancel": { describe: "Stop the running reply, as the stop button does.", run: () => { cancelDesktopConversationPrompt(); return { cancelled: true }; } },
      "conversation.openAssistant": { describe: "Open the Avatar conversation.", run: async () => { await openDesktopAssistant(); return { opened: true }; } },
      "workerThread.open": {
        describe: "Open a worker thread, or close it with null. args: {\"conversationId\": string|null}",
        run: args => { const id = (args as { conversationId?: string | null } | null)?.conversationId ?? undefined; setOpenedWorkerThreadId(id); return { openedWorkerThreadId: id ?? null }; },
      },
      "activity.dismissStaleTask": {
        describe: "Dismiss one day-old offline worker from local idle checks, without changing signed history. Supply conversationId and runId.",
        run: args => {
          const { conversationId, runId } = args as { conversationId: string; runId: string };
          const row = desktopWorkspace.projections[conversationId];
          const run = row?.runs.find(r => r.runId === runId);
          const key = row && run && staleTaskKey(row, run, localDeviceId, taskOwnersOnline, Date.now());
          if (!key || !meshStarted || meshStartFailed) throw new Error("Only a stale offline task can be dismissed.");
          localStorage.setItem(key, "dismissed");
          return { dismissedLocally: true };
        },
      },
      "activity.snapshot": {
        describe: "Foreground activity counts for idle background jobs",
        run: () => {
          const rows = Object.values(desktopWorkspace.projections);
          return {
            openRuns: rows.filter(row => activeRuns(row).length > 0).length + pendingPromptCount + (desktopWorkspaceReady ? 0 : 1),
            streaming: rows.reduce((n, row) => n + row.streaming.length, 0),
            approvals: rows.reduce((n, row) => n + row.approvals.filter(openApproval).length, 0),
            voiceActive: nativeVoiceState.active || nativeVoiceState.pending,
            lastInputAtMs: lastInteraction.current,
          };
        },
      },
      "profiles.status": {
        describe: "Live busy/progress for every profile and open conversation. Read-only.",
        run: () => {
          const templates = [...profileTemplates.values()];
          const knownIds = new Set(templates.map(template => template.templateId));
          const conversations = Object.entries(desktopWorkspace.projections).map(([conversationId, projection]) => {
            const task = (projection.conversation as { task?: { profileId?: string } }).task;
            const attributed = backgroundProfiles[conversationId]?.profileId;
            const profileId = attributed
              ?? (typeof task?.profileId === "string" && task.profileId ? task.profileId : undefined)
              ?? conversationId.split(":task:")[0]
              ?? conversationId;
            const openRuns = activeRuns(projection);
            const pendingApprovals = projection.approvals.filter(approval => approval.status === "pending").length;
            const streaming = projection.streaming.length;
            const reasons: string[] = [];
            if (openRuns.length) reasons.push("open_run");
            if (streaming) reasons.push("streaming");
            if (pendingApprovals) reasons.push("approval");
            return {
              conversationId,
              profileId,
              title: projection.conversation.title,
              busy: reasons.length > 0,
              reasons,
              openRuns: openRuns.length,
              streaming,
              approvals: pendingApprovals,
              runStates: projection.runs.slice(-5).map(run => run.state),
            };
          });
          for (const row of conversations) {
            if (!knownIds.has(row.profileId)) knownIds.add(row.profileId);
          }
          const profiles = [...knownIds].map(profileId => {
            const template = profileTemplates.get(profileId);
            const rows = conversations.filter(row => row.profileId === profileId);
            const reasons = [...new Set(rows.flatMap(row => row.reasons))];
            return {
              profileId,
              displayName: template?.displayName ?? profileId,
              busy: reasons.length > 0,
              reasons,
              openRuns: rows.reduce((n, row) => n + row.openRuns, 0),
              streaming: rows.reduce((n, row) => n + row.streaming, 0),
              approvals: rows.reduce((n, row) => n + row.approvals, 0),
              conversations: rows.map(row => row.conversationId),
            };
          });
          return {
            profiles: profiles.sort((a, b) => a.displayName.localeCompare(b.displayName)),
            conversations: conversations.filter(row => row.busy),
            activeConversationId: desktopWorkspace.activeConversationId ?? null,
          };
        },
      },
      "workspace.snapshot": {
        describe: "Conversations and the last messages of one. args: {\"conversationId\"?: string, \"limit\"?: number (default 20)}",
        run: args => {
          const { conversationId, limit } = (args ?? {}) as { conversationId?: string; limit?: number };
          const id = conversationId ?? openedWorkerThreadId ?? desktopWorkspace.activeConversationId;
          const projection = id ? desktopWorkspace.projections[id] : undefined;
          return {
            activeConversationId: desktopWorkspace.activeConversationId ?? null,
            conversations: desktopWorkspace.conversations,
            conversationId: id ?? null,
            messages: projection?.messages.slice(-(limit ?? 20)) ?? [],
            runs: projection?.runs.slice(-5) ?? [],
            openRuns: projection?.runs.filter(run => conversationBusy({ runs: [run], streaming: [] })) ?? [],
            streaming: projection?.streaming ?? [],
            approvals: projection?.approvals ?? [],
            errors: desktopWorkspace.errors,
          };
        },
      },
      "onboarding.complete": { describe: "Finish one walkthrough step, as Continue does. args: {\"step\"?: step id, default the current one}", run: args => {
        const step = ((args as { step?: string } | null)?.step ?? onboarding.step) as Parameters<typeof onboarding.completeStep>[0] | undefined;
        if (!step) return { completed: null };
        if (step === onboarding.step && !onboarding.canContinue) throw new Error(`The ${step} step cannot continue yet.`);
        onboarding.completeStep(step);
        return { completed: step };
      } },
      "onboarding.skip": { describe: "Skip a skippable walkthrough step. args: {\"step\"?: step id}", run: args => {
        const step = ((args as { step?: string } | null)?.step ?? onboarding.step) as Parameters<typeof onboarding.skipStep>[0] | undefined;
        if (step) onboarding.skipStep(step);
        return { skipped: step ?? null };
      } },
      "onboarding.completeAll": { describe: "Close the walkthrough, marking every step done.", run: () => { onboarding.completeAll(); return { completed: true }; } },
      "onboarding.restart": { describe: "Show the walkthrough again from the start.", run: () => { onboarding.restart(); return { restarted: true }; } },
      "inference.status": { describe: "Show enrolled inference availability without model or prompt data.", run: () => ({
        meshStarted, meshStartFailed, hostPairingReady, meshStartupDiagnostic,
        devices: meshSnapshot.connectedDevices.map(d => ({
          deviceId: d.deviceId,
          enrolled: pairedDevices.some(p => p.deviceId === d.deviceId && !p.revokedAt),
          hosting: d.capabilities.some(c => c.id === "assistant.inference.v1" && c.kind === "host"),
        })),
      }) },
      "inference.request": { describe: "Send a model request to an enrolled computer over OpenRTC.", run: async args => {
        const { deviceId, request } = args as { deviceId: string; request: import("@assistant/core/browser").InferenceWireRequest };
        const paired = await getNativePairedConversationDevice(deviceId);
        if (!paired || paired.revokedAt || !meshHost || !hostPairingReady) throw new Error("The inference host is not enrolled or Avatar is not ready.");
        return meshHost.requestInference(deviceId, request);
      } },
      "files.devices": { describe: "List the enrolled devices file search can ask.", run: () => ({ devices: fileDevices }) },
      "files.request": { describe: "Ask an enrolled computer about its files.", run: args => {
        const { deviceId, request, limitMs } = args as { deviceId: string; request: import("@assistant/core/browser").FileRequest; limitMs: number };
        return deviceFiles.ask(deviceId, request, { limitMs });
      } },
      "auth.status": { describe: "Show desktop account sign-in and OpenRTC connection status.", run: () => ({
        signedIn: Boolean(authSession),
        email: authSession?.account.email ?? null,
        uid: authSession?.account.uid ?? null,
        meshStarted,
        meshStartFailed,
        hostPairingReady,
        meshStartupDiagnostic,
        connectedDevices: meshSnapshot.connectedDevices.map(d => ({ deviceId: d.deviceId, displayName: d.displayName })),
      }) },
      "auth.signIn": { describe: "Sign in with email and password (owner CLI only). args: {\"email\": string, \"password\": string}", run: async args => {
        if (!authActions) throw new Error("Account authentication is not configured in this build.");
        const { email, password } = (args ?? {}) as { email?: string; password?: string };
        if (!email?.trim() || !password) throw new Error("Email and password are required.");
        await authActions.signIn(email.trim(), password);
        return { signedIn: true, email: email.trim() };
      } },
      "auth.signOut": { describe: "Sign out of the desktop account (owner CLI only).", run: async () => {
        if (!authActions) throw new Error("Account authentication is not configured in this build.");
        await authActions.signOut();
        return { signedOut: true };
      } },
      "devices.reconnect": { describe: "Reconnect device sync, as Retry connection does.", run: () => { setMeshActivation(value => value + 1); return { reconnecting: true }; } },
    }),
    bridge: tauriBridge as unknown as Record<string, unknown>,
    replica: () => historyReplication?.store,
    invoke: (command, args) => invoke(command, args),
    replicaChanged: () => {
      historyReplication?.notifyChanged();
      reconcileProfilesRef.current();
      void workspaceHostProtocolRef.current?.replicaLocalCommitted().catch(() => undefined);
    },
  };
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    return serveCtlUi({
      host: () => ctlUiHostRef.current,
      listen: handler => listen<CtlUiRequest>("assistant://ctl-ui-request", event => handler(event.payload)),
      reply: (id, result, error) => invoke("assistant_desktop_ctl_ui_reply", { id, result, error: error ?? null }),
    });
  }, []);
  function refreshModelAssignments() {
    void harnessRef.current?.companionStatus?.().then(status => {
      if (status.companionModel) setCompanionModel(status.companionModel);
      if (status.workerModel) setWorkerModel(status.workerModel);
    });
  }

  const accountLedger = useAccountDeviceLedger(localDisplayName, localDeviceId);
  const entitlementDenial = useSyncExternalStore(subscribeAccountEntitlementDenial, lastAccountEntitlementDenial, () => null);
  const entitlementBlocked = entitlementDenial?.reason === "device-limit"
    || entitlementDenial?.reason === "hosted-cap"
    || entitlementDenial?.reason === "device-revoked";
  const desktopDevices = <EnrolledDevices snapshot={meshSnapshot} localDeviceId={localDeviceId} localName={localDisplayName}
    forked={forkedDevices}
    hostReady={hostPairingReady && meshStarted}
    startupFailure={meshStartFailed ? meshStartupDiagnostic || "Device sync could not start." : undefined}
    pairedDevices={pairedDevices} forgotten={forgottenDevices}
    account={accountLedger.ready ? {
      devices: accountLedger.devices, removedDevices: accountLedger.removedDevices,
      notice: accountDeviceNotice({ ...accountLedger, message: accountLedger.message || (entitlementBlocked ? entitlementDenial?.message : "") }),
      onRemove: accountLedger.remove, onRestore: accountLedger.restore,
    } : undefined}
    onRevoke={revokeAuthorizedDevice} onRestore={restoreAuthorizedDevice} onRemove={removeOfflineDevice} />;

  return (
    <div ref={presentationShellRef} style={{ display: "contents" }} data-assistant-shell-open={presentationShellOpen ? "true" : "false"}>
    <AppShell sidebar={null}>
      <DesktopNavigationShell view={primaryView === "devices" || primaryView === "account" ? "settings" : primaryView} onNavigate={view => {
        if (view === "chat") returnToDesktopChat();
        else if (view === "devices" || view === "account") {
          setSettingsSection(current => ({ id: view, revision: (current?.revision ?? 0) + 1 }));
          setPrimaryView("settings");
          void refreshDesktopHarnessSettings();
        } else {
          setPrimaryView(view);
          if (view === "settings") { setSettingsSection(undefined); void refreshDesktopHarnessSettings(); }
        }
      }}>
        <span className="sr-only" role="status">Avatar: {statusLabel}{displayStatus === "setup" ? <span>{state.hermesStatus !== "ready" ? " — Hermes needs setup" : " — Choose an available model in Settings"}</span> : null}</span>
        <DevicesDialog open={devicesDialogOpen} onOpenChange={setDevicesDialogOpen} connectivity={deviceConnectivity}
          retrying={deviceRetrying} onRetry={() => void retryDeviceConnection()}
          onManage={() => {
            setDevicesDialogOpen(false);
            setSettingsSection(current => ({ id: "devices", revision: (current?.revision ?? 0) + 1 }));
            setPrimaryView("settings");
          }} />
        <Dialog open={diagnosticsOpen} onOpenChange={setDiagnosticsOpen}>
          <DialogPopup size="lg" closeLabel="Close diagnostics">
            <DialogHeader>
              <DialogTitle>Conversation diagnostics</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <ConversationDiagnosticsPanel
                diagnostics={conversationDiagnostics}
                loading={diagnosticsLoading}
                exporting={diagnosticsExporting}
                recovering={diagnosticsRecovering}
                error={diagnosticsError}
                onRefresh={() => void refreshConversationDiagnostics()}
                onExport={exportConversationDiagnostics}
                onRetryRecovery={() => void retryConversationWritableStorage()}
              />
            </DialogBody>
          </DialogPopup>
        </Dialog>
        <Dialog open={memoryOpen} onOpenChange={setMemoryOpen}>
          <DialogPopup closeLabel="Close memory settings">
            <DialogHeader>
              <DialogTitle>Avatar memory</DialogTitle>
              <DialogDescription>
                {memoryStatus?.health === "ready"
                  ? "Ready"
                  : memoryStatus?.health === "setting_up"
                    ? "Setting up"
                    : memoryStatus?.health === "attention"
                      ? "Needs attention"
                      : "Off"}
              </DialogDescription>
            </DialogHeader>
            <DialogBody>
              {memoryOpen && isTauriEnvironment() && Object.keys(backgroundExtras(profileTemplates.values())).length > 0 && <PersonalityReview />}
              <p className="text-muted-foreground">
                Memory stays on this host and is managed by the active agent runtime.
              </p>
              {!memoryStatus ? (
                <p className="text-muted-foreground">
                  Long-term memory will become available when Avatar is ready.
                </p>
              ) : null}
              {memoryStatus?.capabilities.search ? (
                <form
                  className="flex gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const query = memoryQuery.trim();
                    void runMemoryControl(query
                      ? { kind: "search", query, limit: 50 }
                      : { kind: "list", limit: 50 });
                  }}
                >
                  <label className="sr-only" htmlFor="assistant-memory-search">
                    Search memory
                  </label>
                  <Input
                    id="assistant-memory-search"
                    className="flex-1"
                    value={memoryQuery}
                    onChange={(event) => setMemoryQuery(event.target.value)}
                    placeholder="Search what I remember"
                    maxLength={512}
                  />
                  <Button type="submit" variant="outline" size="icon" aria-label="Search memory" disabled={memoryLoading}>
                    {memoryLoading ? <Spinner /> : <Search aria-hidden="true" />}
                  </Button>
                </form>
              ) : null}
              {memoryError ? <Notice variant="error">{memoryError}</Notice> : null}
              {!memoryLoading && memoryStatus?.health === "ready" && memoryRecords.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-muted-foreground">
                  Nothing remembered here yet.
                </p>
              ) : null}
              {memoryRecords.length > 0 ? (
                <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                  {memoryRecords.map((record) => (
                    <li key={record.memoryId} className="px-3 py-2.5">
                      {memoryEditingId === record.memoryId ? (
                        <div className="grid gap-2">
                          <label className="sr-only" htmlFor={`memory-${record.memoryId}`}>
                            Correct memory
                          </label>
                          <Textarea
                            id={`memory-${record.memoryId}`}
                            className="min-h-24"
                            value={memoryCorrection}
                            onChange={(event) => setMemoryCorrection(event.target.value)}
                            maxLength={16 * 1024}
                          />
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="ghost"
                              onClick={() => {
                                setMemoryEditingId(undefined);
                                setMemoryCorrection("");
                              }}
                            >
                              Cancel
                            </Button>
                            <Button
                              onClick={() => void runMemoryControl({
                                kind: "correct",
                                memoryId: record.memoryId,
                                correction: memoryCorrection,
                              })}
                              disabled={!memoryCorrection.trim() || memoryLoading}
                            >
                              <Check aria-hidden="true" />
                              Save
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-start gap-2">
                            <div className="min-w-0 flex-1 py-1">
                              <p className="whitespace-pre-wrap text-foreground">
                                {record.summary}
                              </p>
                              <details className="mt-1.5 text-xs text-muted-foreground">
                                <summary className="cursor-pointer hover:text-foreground">
                                  Why this is remembered
                                </summary>
                                <p className="mt-1">
                                  {memoryTrustLabel(record.provenance.trustClass)}
                                </p>
                                {record.provenance.observedAt ? (
                                  <p>{memoryObservedLabel(record.provenance.observedAt)}</p>
                                ) : null}
                                {record.provenance.sourceMessageIds.length ? (
                                  <p>
                                    Based on {record.provenance.sourceMessageIds.length}
                                    {" "}conversation source
                                    {record.provenance.sourceMessageIds.length === 1 ? "" : "s"}.
                                  </p>
                                ) : null}
                              </details>
                            </div>
                            <div className="flex shrink-0 gap-0.5">
                              {memoryStatus?.capabilities.correct ? (
                                <Button
                                  variant="ghost-muted"
                                  size="icon-sm"
                                  aria-label="Correct memory"
                                  onClick={() => {
                                    setMemoryEditingId(record.memoryId);
                                    setMemoryCorrection(record.summary);
                                    setMemoryForgetId(undefined);
                                  }}
                                >
                                  <Pencil aria-hidden="true" />
                                </Button>
                              ) : null}
                              {memoryStatus?.capabilities.forget ? (
                                <Button
                                  variant="ghost-muted"
                                  size="icon-sm"
                                  aria-label="Forget memory"
                                  onClick={() => {
                                    setMemoryForgetId(record.memoryId);
                                    setMemoryEditingId(undefined);
                                  }}
                                >
                                  <Trash2 aria-hidden="true" />
                                </Button>
                              ) : null}
                            </div>
                          </div>
                          {memoryForgetId === record.memoryId ? (
                            <Notice variant="error" className="mt-2 items-center" title="Forget this memory?" action={<div className="flex gap-2">
                              <Button size="sm" variant="ghost" onClick={() => setMemoryForgetId(undefined)}>
                                Keep
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                onClick={() => void runMemoryControl({
                                  kind: "forget",
                                  memoryId: record.memoryId,
                                })}
                                disabled={memoryLoading}
                              >
                                Forget
                              </Button>
                            </div>} />
                          ) : null}
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}
            </DialogBody>
          </DialogPopup>
        </Dialog>
          <motion.div key={primaryView} className="flex min-h-0 flex-1 flex-col" initial={reducedMotion ? false : { x: 8 }} animate={{ x: 0 }} transition={{ duration: reducedMotion ? 0 : 0.19, ease: "easeOut" }}>
        {primaryView !== "chat" ? <ApprovalCenter approvals={[...workspaceApprovals, ...approvals, ...selfConfigApprovals]} onDecision={decideApproval} onApprovalSettings={openApprovalSettings} /> : null}
        {primaryView === "chat" ? (
          <DesktopFileActions deviceId={localDeviceId} files={deviceFiles}
            reachable={fileDevices.filter(device => device.connected && !device.phone).map(device => device.deviceId).join("\n")}>
          <WorkerStage conversationId={visibleConversationId} workers={workers} replication={historyReplication}
            profileTemplates={profileTemplates}
            showDiagnostics={showChatDiagnostics}
            resolveDiagnostics={resolveProfileDiagnostics}
            liveRoutes={liveRunRoutes}
            projections={desktopWorkspace.projections} viewingDeviceId={localDeviceId} approval={liveChatApprovals}
            onWorkerThreadChange={setOpenedWorkerThreadId}
            messageActions={{ speakingMessageId, onSpeak: (messageId, text) => void speakMessage(messageId, text), onStopSpeaking: stopSpeaking,
              onDeleteMessages: visibleTranscript && visibleConversationId && !workspaceBusy
                ? messageIds => deleteDesktopConversationMessages(visibleConversationId, messageIds) : undefined }}
            loadToolResultImage={loadNativeToolResultImage} onOpenReport={isTauriEnvironment() ? openNativeReport : undefined}>
          <IceCreamHarness
            welcome={welcomeConversation || onboarding.active}
            approval={<MainThreadOnly>{chatApprovals}</MainThreadOnly>} composer={onboarding.active ? undefined : historyComposer}>
            {desktopWorkspaceNotice ? (
              <ConversationStateNotice
                className="mt-3"
                state={desktopWorkspaceNotice.state}
                description={desktopWorkspaceNotice.description}
              />
            ) : activeWorkspaceConversation?.archivedAt ? (
              <ConversationStateNotice
                className="mt-3"
                state="reset"
                title="This conversation is archived"
                description="Restore it to keep chatting."
              />
            ) : routeStatus === "missing" && modelConversationId !== DEFAULT_AGENT_ID ? (
              // A specialist never falls back to Avatar's model, so say which config is empty and offer the fix.
              <ConversationStateNotice
                className="mt-3"
                state="failure"
                title="This profile needs a model"
                description="Install one on this computer, or choose another."
                action={<Button type="button" size="sm" variant="outline" onClick={openModelConfigSettings}>Choose a model</Button>}
              />
            ) : null}
            {onboarding.active && onboarding.step ? (
              <OnboardingWalkthrough
                step={onboarding.step}
                index={Math.max(0, onboarding.index)}
                total={onboarding.total}
                canContinue={onboarding.canContinue}
                firstName={authSession?.account.displayName?.trim().split(/\s+/u)[0]}
                setup={nativeSetup}
                download={componentDownload}
                modelDownload={modelDownload}
                setupRetrying={false}
                setupRetryError={runtimePreparationError}
                onRetrySetup={() => void prepareNativeAssistant()}
                client={selectedRuntimeClient}
                runtime={onboardingRuntime}
                onRuntimeSnapshot={snapshot => {
                  setOnboardingRuntime(snapshot);
                  deviceRuntimeHost.changed();
                }}
                replica={historyReplication?.store}
                replicaChanged={async () => { await workspaceHostProtocolRef.current?.replicaLocalCommitted(); }}
                sharedKeys={sharedProviderKeys}
                accountControl={accountControl}
                signedIn={Boolean(authSession?.account)}
                ttsModel={ttsModel === "pocket" ? "pocket" : "omnivoice"}
                ttsAutoRead={ttsAutoRead}
                installationAllowed={runtimePreparationPolicy !== "existing_only"}
                onVoiceSelected={model => {
                  stopSpeaking();
                  setTtsModel(model);
                  setTtsSpeed(1);
                  void selectedRuntimeClient.mutate({ voiceModel: model }).catch(() => undefined);
                }}
                onAutoReadChange={enabled => void changeSpeechAutoResponse(enabled)}
                onApplyDefaults={async () => {
                  if (selectedRuntimeClient.online) {
                    const snapshot = await selectedRuntimeClient.readSnapshot();
                    if (snapshot && snapshot.maxVramPercent == null) {
                      await selectedRuntimeClient.mutate({ maxVramPercent: DEFAULT_MAX_VRAM_PERCENT });
                    }
                  }
                  if (historyReplication) {
                    await seedDefaultProfiles(historyReplication.store);
                    await workspaceHostProtocolRef.current?.replicaLocalCommitted().catch(() => undefined);
                  }
                  reconcileProfilesRef.current();
                  await refreshHermesStatus();
                }}
                onCompleteStep={onboarding.completeStep}
                onSkipStep={onboarding.skipStep}
                onFinished={onboarding.completeAll}
              />
            ) : (
              <AvatarChatLayout active={!openedWorkerThreadId}>
              <AssistantChatStage
                mode={welcomeConversation ? "welcome" : "history"}
                firstName={authSession?.account.displayName?.trim().split(/\s+/u)[0]}
                composer={chatComposer}
                approval={chatApprovals}
                ready={chatReady}
                onSuggestion={(text) => void sendDesktopConversationPrompt(text).catch(() => undefined)}
              >
                <ConversationPanel
                  topInset={44}
                  key={desktopWorkspace.activeConversationId ?? "local-chat"}
                  messages={desktopWorkspaceReady ? workspaceMessages : state.messages}
                  showThinking={profileTemplates.get(visibleConversationId ?? "")?.showThinking ?? false}
                  workers={workers}
                  transcript={visibleTranscript
                    ? { items: withLiveReplies(visibleTranscript.items, activeWorkspaceProjection?.streaming ?? []) as typeof visibleTranscript.items, viewingDeviceId: localDeviceId } : undefined}
                  streaming={desktopWorkspaceReady ? workspaceBusy : pendingPromptCount > 0}
                  screenFrame={visibleHermesScreenFrame}
                  loadToolResultImage={loadNativeToolResultImage}
                  onOpenReport={isTauriEnvironment() ? openNativeReport : undefined}
                  speakingMessageId={speakingMessageId}
                  onSpeak={(messageId, text) => void speakMessage(messageId, text)}
                  onStopSpeaking={stopSpeaking}
                  onRetry={(!chatReady || !desktopWorkspaceReady || workspaceBusy)
                    ? undefined
                    : retryDesktopConversationMessage}
                  onDeleteMessages={visibleTranscript && visibleConversationId && !workspaceBusy
                    ? (messageIds) => deleteDesktopConversationMessages(visibleConversationId, messageIds) : undefined}
                  // An overtaken prompt is asked again as a new turn after the whole history.
                  onAskAgain={(!chatReady || !desktopWorkspaceReady || workspaceBusy || activeWorkspaceConversation?.archivedAt)
                    ? undefined
                    : (message) => void sendDesktopConversationPrompt(message.text).catch(() => undefined)}
                  onRecommendationDraft={chatReady && desktopWorkspaceReady && activeWorkspaceConversation
                    && !activeWorkspaceConversation.archivedAt ? (suggestedDraft) => {
                      const controller = visibleLocalControllerRef.current;
                      if (!controller) throw new Error("Conversation storage is not ready.");
                      const conversationId = activeWorkspaceConversation.conversationId;
                      const currentDraft = controller.getSnapshot().drafts[conversationId]?.trimEnd() ?? "";
                      controller.setDraft(conversationId, [currentDraft, suggestedDraft].filter(Boolean).join("\n\n"));
                    } : undefined}
                />
              </AssistantChatStage>
              </AvatarChatLayout>
            )}
          </IceCreamHarness>
          </WorkerStage>
          </DesktopFileActions>
        ) : (
          <DesktopSettingsPage
            communications={isTauriEnvironment() ? <DiscordSettings gateway={communicationsManagement?.discord} /> : undefined}
            key={settingsSection?.revision ?? 0}
            initialSection={settingsSection?.id}
            onClose={returnToDesktopChat}
            providers={<ProviderPages aside={<SettingsDeviceSelector plain devices={settingsDevices} value={selectedSettingsDevice.id} onChange={setSettingsDeviceId} />}>
              <ProvidersSettings key={`${selectedRuntimeClient.deviceId}:${selectedRuntimeClient.online}`}
                client={selectedRuntimeClient} replica={historyReplication?.store} sharedKeys={sharedProviderKeys}
                replicaChanged={async () => {
                  reconcileProfilesRef.current();
                  await workspaceHostProtocolRef.current?.replicaLocalCommitted();
                }}
                onSaved={() => {
                  refreshModelAssignments();
                  if (selectedRuntimeClient.local) {
                    void refreshHermesStatus();
                    void refreshOllamaStatus(selectedModelRef.current);
                  }
                }} />
            </ProviderPages>}
            models={<>
              {historyReplication ? <DesktopProfilesSettings ready={state.hermesStatus === "ready"} harnesses={harnessFleet.harnesses}
                devices={meshSnapshot.connectedDevices.map((device) => ({
                  id: device.deviceId, name: device.displayName,
                  harnessHost: device.capabilities.some((capability) => capability.id === "assistant.harness.v1" && capability.kind === "host"),
                }))}
                localDeviceId={localDeviceId} localOps={localProfileOps} remoteModelOps={remoteProfileModelOps}
                replica={historyReplication.store} subscribeReplica={historyReplication.subscribe}
                deviceViews={() => settingsDeviceCache.current}
                prepareDevices={async () => { await readLocalDeviceViewRef.current().catch(() => undefined); }}
                replicaChanged={async () => {
                  reconcileProfilesRef.current();
                  await workspaceHostProtocolRef.current?.replicaLocalCommitted();
                }} />
                : <SettingsSection title="Profiles" aria-label="Profiles" description="Your profiles will appear here in a moment." />}
              {historyReplication ? <ModelConfigsSettings
                replica={historyReplication.store}
                subscribeReplica={historyReplication.subscribe}
                replicaChanged={async () => { await workspaceHostProtocolRef.current?.replicaLocalCommitted(); }}
                deviceViews={() => settingsDeviceCache.current}
                inventoryKey={modelInventoryKey}
                prepareDevices={async (onDeviceRead) => {
                  const verified = new Map<string, DeviceView>();
                  const record = (deviceId: string, view: DeviceView) => {
                    verified.set(deviceId, view);
                    onDeviceRead?.(deviceId, view);
                  };
                  await Promise.allSettled([
                    localDeviceId && readLocalDeviceViewRef.current().then(view => record(localDeviceId, view)),
                    ...modelConfigHosts.map(async (deviceId) => {
                      const view = await loadSettingsDevice(deviceId);
                      settingsDeviceCache.current.set(deviceId, view);
                      record(deviceId, view);
                    }),
                  ]);
                  return verified;
                }}
                deviceName={deviceId => settingsDevices.find(device => device.id === deviceId)?.name ?? deviceId}
                cloudModels={() => localDeviceId ? loadCloudModelCandidates(localDeviceId, manageLocalModels) : Promise.resolve([])}
              /> : null}
            </>}
            runtimes={<>
              {settingsDevices.length > 1
                ? <SettingsDeviceSelector devices={settingsDevices} value={selectedSettingsDevice.id} onChange={setSettingsDeviceId} />
                : null}
              <ThisComputerSettings key={`${selectedRuntimeClient.deviceId}:${selectedRuntimeClient.online}`}
                client={selectedRuntimeClient} replica={historyReplication?.store} onOpenProviders={openProviderSettings}
                onRestartOnboarding={() => {
                  onboarding.restart();
                  returnToDesktopChat();
                }}
                onSaved={() => {
                  refreshModelAssignments();
                  if (selectedRuntimeClient.local) {
                    void refreshHermesStatus();
                    void refreshOllamaStatus(selectedModelRef.current);
                  }
                }} />
            </>}
            character={<>
              {isTauriEnvironment() ? <AvatarModeSettings onChanged={() => { characterPresenceRef.current?.used(); setPersonalityRevision(value => value + 1); }}
                elsewhere={characterHomeId && characterHomeId !== runtimeDeviceId
                  ? settingsDevices.find(device => device.id === characterHomeId)?.name ?? "another computer" : undefined}
                onBringHere={() => characterPresenceRef.current?.used()}
                applyCharacter={async enabled => {
                  if (!historyReplication) throw new Error("Saved profiles are unavailable on this computer.");
                  const changed = await followAvatarMode(historyReplication.store, await avatarCharacters(), enabled);
                  if (changed) await avatarCharacterChanged();
                  return changed;
                }}><OverlaySettings /></AvatarModeSettings> : null}
              {historyReplication && isTauriEnvironment() ? <BackgroundExtrasSettings replica={historyReplication.store}
                subscribeReplica={historyReplication.subscribe} replicaChanged={avatarCharacterChanged}
                deviceName={deviceId => settingsDevices.find(device => device.id === deviceId)?.name ?? "another computer"} /> : null}
              {historyReplication ? <PersonalitySettings key={personalityRevision} replica={historyReplication.store}
                characters={avatarCharacters} replicaChanged={avatarCharacterChanged} /> : null}
            </>}
            voice={<>
              {settingsDevices.length > 1
                ? <SettingsDeviceSelector devices={settingsDevices} value={selectedSettingsDevice.id} onChange={setSettingsDeviceId} />
                : null}
              {isTauriEnvironment() ? <NativeVoiceControls state={nativeVoiceState} disabled={!desktopWorkspaceReady || !voiceReady}
                onStart={() => void nativeVoice.start(ttsModel === "pocket" ? "pocket" : "omnivoice")}
                onStop={() => void nativeVoice.stop()} /> : null}
              {isTauriEnvironment()
                ? <fieldset disabled={nativeVoiceState.active} className="min-w-0"><LocalVoiceSettings installationAllowed={runtimePreparationPolicy !== "existing_only"} model={ttsModel === "pocket" ? "pocket" : "omnivoice"} onVoiceSelected={model => {
                  stopSpeaking();
                  setTtsModel(model);
                  setTtsSpeed(1);
                  void selectedRuntimeClient.mutate({ voiceModel: model }).catch(() => undefined);
                }} /></fieldset> : null}
              <SettingsSection title="Replies">
                <ToggleField label="Read replies aloud" selected={ttsAutoRead} onChange={enabled => void changeSpeechAutoResponse(enabled)} />
              </SettingsSection>
            </>}
            developerApi={isTauriEnvironment() ? <DeveloperApiSettings hosts={meshSnapshot.connectedDevices.filter(device =>
              device.deviceId !== localDeviceId && pairedDevices.some(p => !p.revokedAt && p.deviceId === device.deviceId)
              && device.capabilities.some(c => c.id === "assistant.inference.v1" && c.kind === "host"))} /> : undefined}
            permissions={<>
              <AgentApprovalSettings harness={harnessRef.current} />
              <SettingsSection title="Files">
                <SettingsRow aria-label="Project folder" title="Project folder"
                  description="Where Avatar works with files. Chats you already started keep their folder."
                  control={<>
                    {hermesWorkspace ? <Button variant="ghost" disabled={hermesWorkspaceBusy} onClick={() => void clearHermesWorkspace()}>Use home</Button> : null}
                    <Button variant="outline" disabled={hermesWorkspaceBusy} onClick={() => void chooseHermesWorkspace()}>
                      {hermesWorkspaceBusy ? "Opening…" : "Choose folder"}
                    </Button>
                  </>}>
                  <p className="min-w-0 break-all rounded-lg border border-border bg-secondary px-2.5 py-1.5 font-mono text-xs text-foreground" aria-live="polite">
                    {hermesWorkspace === undefined ? "Loading folder…" : hermesWorkspace ?? "Home folder"}
                  </p>
                  {hermesWorkspaceError ? <StatusText role="alert" tone="error">{hermesWorkspaceError}</StatusText> : null}
                </SettingsRow>
              </SettingsSection>
            </>}
            updates={<HostUpdatesSettings hostId="local-app" hostName="this app" connected request={async request => {
              const service = workspaceHostServiceRef.current;
              if (request.action !== "execute") return nativeAppMaintenance(request);
              service?.beginAppMaintenance();
              let armed = false;
              try {
                const result = await nativeAppMaintenance(request);
                armed = result.phase === "restarting";
                if (armed) { const final = await nativeAppMaintenance({ action: "finalize", operationId: request.operationId }); armed = false; return final; }
                return result;
              } finally {
                try {
                  if (armed) await nativeAppMaintenance({ action: "cancel", operationId: request.operationId });
                } finally { service?.endAppMaintenance(); }
              }
            }} />}

            account={<>
              {accountControl ?? <SettingsSection title="Account"><SettingsRow title="Signed in" description={authSession?.account.email ?? "Sign-in isn’t available in this version. Avatar still works on this computer."} /></SettingsSection>}
            </>}
            devices={desktopDevices}
          />
        )}
          </motion.div>
        <Dialog open={computerUsePermissionsOpen} onOpenChange={(open: boolean) => {
          if (!open) closeComputerUsePermissions();
        }}>
          <DialogPopup closeLabel="Close computer use permissions">
            <DialogHeader>
              <DialogTitle>Allow computer use</DialogTitle>
              <DialogDescription>
                Avatar uses CuaDriver to see and control this Mac. Turn it on in two places: Accessibility, and Screen &amp; System Audio Recording.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="gap-3 text-muted-foreground">
              <p>
                Come back here when both are on. If a step already failed, ask Avatar to try again.
              </p>
              {computerUsePermissionsPhase === "requesting" ? <StatusText role="status" tone="default" className="flex items-center gap-2 text-sm"><Spinner />Opening System Settings…</StatusText> : null}
              {computerUsePermissionsPhase === "waiting" ? <StatusText role="status" tone="default" className="flex items-center gap-2 text-sm"><Spinner />Waiting for both permissions…</StatusText> : null}
              {computerUsePermissionsPhase === "ready" ? <Notice variant="success" role="status">Avatar can use this Mac now.</Notice> : null}
              {computerUsePermissionsPhase === "incomplete" && !computerUsePermissionsError ? <p role="status">Something is still off. Open the settings again to finish.</p> : null}
              {computerUsePermissionsError ? <Notice variant="error">{computerUsePermissionsError}</Notice> : null}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={closeComputerUsePermissions}>{computerUsePermissionsPhase === "ready" ? "Done" : "Not now"}</Button>
              {computerUsePermissionsPhase !== "ready" ? (
                <Button disabled={computerUsePermissionsPhase === "requesting" || computerUsePermissionsPhase === "waiting"} onClick={() => void requestComputerUsePermissions()}>
                  Open System Settings
                </Button>
              ) : null}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
        <Dialog open={profileDetailsOpen} onOpenChange={setProfileDetailsOpen}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>Profiles</DialogTitle>
              <DialogDescription>Each profile has its own scheduled tasks.</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <ul className="rounded-xl bg-secondary/60 py-1">
                {hermesProfiles.map((profile) => (
                  <li key={profile.profileId} className="flex min-h-12 items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{profile.displayName}</p>
                      <p className="truncate text-xs text-muted-foreground">{profile.model ?? "Hermes default model"}</p>
                    </div>
                    <Badge variant={profile.gatewayRunning ? "success" : "secondary"}>{profile.gatewayRunning ? "Ready" : "Stopped"}</Badge>
                  </li>
                ))}
              </ul>
            </DialogBody>
          </DialogPopup>
        </Dialog>
        <Dialog open={createHarnessTaskOpen} onOpenChange={setCreateHarnessTaskOpen}>
          <DialogPopup>
            <DialogHeader><DialogTitle>Create task</DialogTitle></DialogHeader>
            <DialogBody>
              <Field label="Name">
                <Input value={newHarnessTaskName} onChange={(event: ChangeEvent<HTMLInputElement>) => setNewHarnessTaskName(event.target.value)} />
              </Field>
              <Field label="Instructions">
                <Textarea value={newHarnessTaskPrompt} onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setNewHarnessTaskPrompt(event.target.value)} />
              </Field>
              <Field label="Schedule">
                <Input value={newHarnessTaskSchedule} onChange={(event: ChangeEvent<HTMLInputElement>) => setNewHarnessTaskSchedule(event.target.value)} />
              </Field>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setCreateHarnessTaskOpen(false)}>Cancel</Button>
              <Button disabled={harnessTasksBusy || !newHarnessTaskName.trim() || !newHarnessTaskPrompt.trim() || !newHarnessTaskSchedule.trim()} onClick={() => void createDesktopHarnessTask()}>
                Create
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
        <Dialog open={Boolean(editHarnessTask)} onOpenChange={(open: boolean) => { if (!open) setEditHarnessTask(undefined); }}>
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>Edit task</DialogTitle>
              <DialogDescription>Changes are checked against the latest host revision.</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <Field label="Name">
                <Input value={editHarnessTask?.name ?? ""} onChange={(event: ChangeEvent<HTMLInputElement>) => setEditHarnessTask((current) => current ? { ...current, name: event.target.value } : current)} />
              </Field>
              {editHarnessTask && hermesJobHasNonPromptSource(editHarnessTask.job) ? (
                <p className="text-muted-foreground">This task uses {editHarnessTask.job.skills?.length ? `skills (${editHarnessTask.job.skills.join(", ")})` : "a script"} on its Hermes host. Its source stays intact when you edit the name or schedule.</p>
              ) : (
                <Field label="Instructions">
                  <Textarea value={editHarnessTask?.prompt ?? ""} onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setEditHarnessTask((current) => current ? { ...current, prompt: event.target.value } : current)} />
                </Field>
              )}
              <Field label="Schedule">
                <Input value={editHarnessTask?.schedule ?? ""} onChange={(event: ChangeEvent<HTMLInputElement>) => setEditHarnessTask((current) => current ? { ...current, schedule: event.target.value } : current)} />
              </Field>
              {harnessTasksError ? <Notice variant="error">{harnessTasksError}</Notice> : null}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setEditHarnessTask(undefined)}>Cancel</Button>
              <Button disabled={harnessTasksBusy || !editHarnessTask?.name.trim() || (!hermesJobHasNonPromptSource(editHarnessTask.job) && !editHarnessTask.prompt.trim()) || !editHarnessTask.schedule.trim()} onClick={() => void saveDesktopHarnessTask()}>
                {harnessTasksBusy ? "Saving…" : "Save changes"}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
        <AlertDialog open={Boolean(deleteHarnessTask)} onOpenChange={(open: boolean) => { if (!open) setDeleteHarnessTask(undefined); }}>
          <AlertDialogPopup>
            <DialogHeader>
              <DialogTitle>Delete task?</DialogTitle>
              <DialogDescription>Hermes will stop scheduling {deleteHarnessTask?.name ?? "this task"}. This cannot be undone.</DialogDescription>
            </DialogHeader>
            {harnessTasksError ? <DialogBody><Notice variant="error">{harnessTasksError}</Notice></DialogBody> : null}
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeleteHarnessTask(undefined)}>Cancel</Button>
              <Button variant="destructive" disabled={harnessTasksBusy} onClick={() => void removeDesktopHarnessTask()}>
                {harnessTasksBusy ? "Deleting…" : "Delete"}
              </Button>
            </DialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </DesktopNavigationShell>
      {runtimePreparationError ? <Notice variant="error" className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-lg">{runtimePreparationError}</Notice> : null}
      {isTauriEnvironment() && nativeVoiceState.active ? <div className="assistant-call-dock"><AssistantCallPanel draggable state={{ ...nativeVoiceState, error: undefined }} level={subscribeVoiceLevel}
        onHangUp={() => void nativeVoice.stop()} onMute={() => void nativeVoice.setMuted(!nativeVoiceState.muted)}
        onSpeaker={() => void nativeVoice.setSpeaker(nativeVoiceState.speaker === false)} /></div> : null}
      {assistantPresentation && renderPresentation ? renderPresentation(assistantPresentation, { navigation: presentationNavigation, shellOpen: presentationShellOpen }) : null}
      <Toaster richColors position="top-right" />
    </AppShell>
    </div>
  );
}

function hermesFeatureLabel(feature: HermesFeatureStatus["feature"]): string {
  switch (feature) {
    case "wake_word": return "Wake word";
    case "voice_mode": return "Continuous voice";
    case "computer_use": return "Computer use";
  }
}

function hermesComputerUseRequestId(event: ConversationStreamProjection): string | undefined {
  if (event.kind === "permission") {
    const approval = recordValue(event.payload);
    return approval?.title === "Computer control" && typeof approval.permissionRequestId === "string"
      ? approval.permissionRequestId : undefined;
  }
  if (event.kind !== "tool" || event.part?.kind !== "tool") return undefined;
  return /^computer[_ -]use(?::|\b)/iu.test(event.part.toolId)
    || /^computer[_ -]use(?::|\b)/iu.test(event.part.title)
    ? event.part.toolCallId : undefined;
}

function startupErrorCode(error: unknown): string {
  return ownerStartupFailure(error).code;
}

function startupErrorDiagnostic(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    const message = current instanceof Error
      ? current.message
      : typeof current === "string"
        ? current
        : "native startup error";
    messages.push(message);
    current = current && typeof current === "object" && "cause" in current
      ? current.cause
      : undefined;
  }
  return messages.join(" <- ")
    .replace(/(?:Bearer\s+)?[A-Za-z0-9_-]{40,}/gu, "[redacted]")
    .slice(0, 512);
}

function testOnlyAuthSession(): AssistantOpenRtcSession | undefined {
  return import.meta.env.MODE === "test" ? TEST_ONLY_AUTH_SESSION : undefined;
}

function memoryTrustLabel(
  trustClass: MemoryRecordSummary["provenance"]["trustClass"],
): string {
  if (trustClass === "explicit_user") return "You asked me to remember this";
  if (trustClass === "user_approved") return "Approved by you";
  if (trustClass === "tool_evidence") return "Learned from a tool result";
  if (trustClass === "untrusted_external") return "Unverified external information";
  return "Learned by Avatar";
}

function memoryObservedLabel(observedAt: string): string {
  const value = new Date(observedAt);
  return Number.isNaN(value.getTime())
    ? "Observation time unavailable"
    : `Observed ${value.toLocaleString()}`;
}

function permissionDetail(payload: unknown): string {
  const params = recordValue(recordValue(payload)?.params);
  const toolCall = recordValue(params?.toolCall);
  return String(toolCall?.title ?? toolCall?.name ?? toolCall?.toolCallId ?? "Review the requested tool action.");
}

function permissionOptions(payload: unknown): (Record<string, unknown> | undefined)[] {
  const params = recordValue(recordValue(payload)?.params);
  return Array.isArray(params?.options) ? params.options.map(recordValue) : [];
}

function permissionOptionIds(payload: unknown): string[] {
  return permissionOptions(payload).flatMap((option) => typeof option?.optionId === "string" ? [option.optionId] : []);
}

function permissionAllowOption(payload: unknown): string | undefined {
  const once = permissionOptions(payload).find((option) => option?.kind === "allow_once");
  return typeof once?.optionId === "string" ? once.optionId : undefined;
}

function readStoredVoice(key: string): KittenVoice | undefined {
  const value = readStoredText(key);
  return KITTEN_TTS_MODEL.voices.find((voice) => voice === value);
}

function readStoredNumber(key: string, fallback: number): number {
  const stored = readStoredText(key);
  if (stored === null) return fallback;
  const value = Number(stored);
  return Number.isFinite(value) ? value : fallback;
}

function readStoredBoolean(key: string): boolean {
  return readStoredText(key) === "true";
}

function readStoredTtsModel(key: string): TtsModelId {
  const stored = readStoredText(key);
  return stored === "kokoro" || stored === "kitten" || stored === "omnivoice" ? stored : "pocket";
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

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function formatOllamaProgress(event: NativeOllamaProgress): string {
  const status = event.status.trim() || "pulling";
  if (typeof event.completed === "number" && typeof event.total === "number" && event.total > 0) {
    const percent = Math.min(100, Math.max(0, Math.floor((event.completed / event.total) * 100)));
    return `Ollama pull ${status}: ${percent}% (${formatBytes(event.completed)} / ${formatBytes(event.total)})`;
  }
  return `Ollama pull ${status}.`;
}

function formatHermesProgress(event: NativeHermesProgress): string {
  const status = event.status.trim() || "info";
  return `Hermes ${event.step} ${status}: ${event.message}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }
  if (bytes >= 1024 ** 2) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

async function withSettingsDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Hermes settings did not respond. Refresh to try again.")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
