import { z } from "zod";
import type { AssistantDeviceCapabilities } from "../conversation/deviceState.js";
import {
  hermesModelReferenceSchema,
  type AssistantTeamConfiguration,
  type HermesModelReference,
  type RoleExecutionTarget,
  type RoleRoutingConfiguration,
} from "./assistantRoles.js";
import {
  catalogHasReadyModel,
  readyCatalogModels,
  sameModelReference,
  type DeviceModelCatalog,
  type ModelPurpose,
} from "./modelCatalog.js";
import type { TinyModelHostCapability } from "./tinyModelHost.js";
import { isTinyModelReference } from "./tinyModelReference.js";

/** Work types a user can assign a model to from the composer picker. */
export const ASSISTANT_WORK_TYPES = ["chat", "research", "computer_use", "vision", "coding", "background"] as const;
export type AssistantWorkType = typeof ASSISTANT_WORK_TYPES[number];
export type BackgroundWorkType = Exclude<AssistantWorkType, "chat">;

/**
 * How each work type maps onto Hermes. Hermes 0.21.6 has no separate
 * computer-use model slot: Computer Use runs in the profile that owns the goal,
 * so it shares `workers` with general background work (`linkedWith`).
 */
export const WORK_TYPE_HERMES_BINDING: Record<AssistantWorkType, {
  label: string;
  description: string;
  /** Hermes purpose in assistant-team.json; chat is a per-conversation override on top of it. */
  purpose: ModelPurpose;
  profileId: string;
  linkedWith?: AssistantWorkType;
}> = {
  chat: { label: "Chat", description: "Answers this conversation", purpose: "workers", profileId: "default" },
  research: { label: "Research", description: "Research profile goals", purpose: "research", profileId: "assistant-researcher" },
  computer_use: { label: "Computer use", description: "Shares the General model in Hermes", purpose: "workers", profileId: "default", linkedWith: "background" },
  vision: { label: "Vision", description: "Screenshots and images", purpose: "vision", profileId: "default" },
  coding: { label: "Coding", description: "Coding profile goals", purpose: "coding", profileId: "assistant-coder" },
  background: { label: "General", description: "Scheduled tasks and delegated work", purpose: "workers", profileId: "default", linkedWith: "computer_use" },
};

/** Profiles bound to any non-chat work type (background, research, coding, vision, computer use) need Hermes tools. */
export function profileNeedsTools(profileId: string): boolean {
  return Object.entries(WORK_TYPE_HERMES_BINDING)
    .some(([workType, binding]) => workType !== "chat" && binding.profileId === profileId);
}

/**
 * Profiles whose turns are plain conversation and may run on a tool-less
 * on-device model as an explicit lightweight primary. Fails closed: every
 * other profile, including profiles a host defines under its own ids (for
 * example a Hermes `coder` profile), is treated as needing Hermes tools.
 */
export const TOOLLESS_CONVERSATION_PROFILE_IDS: readonly string[] = ["assistant-companion"];

export function profileAllowsToollessPrimary(profileId: string): boolean {
  return TOOLLESS_CONVERSATION_PROFILE_IDS.includes(profileId) && !profileNeedsTools(profileId);
}

/** Background work types are applied as Hermes assignments on the target device. */
export const BACKGROUND_WORK_TYPES: readonly BackgroundWorkType[] = ["background", "research", "coding", "vision", "computer_use"];

/** Hermes' current model for one work type, following its own inheritance rules. */
export function assignedModelForWorkType(catalog: DeviceModelCatalog | undefined, workType: BackgroundWorkType): HermesModelReference | undefined {
  const assignments = catalog?.assignments;
  if (!assignments) return undefined;
  const purpose = WORK_TYPE_HERMES_BINDING[workType].purpose;
  return assignments[purpose] ?? assignments.workers;
}

export type PickerDeviceStatus = "online" | "connecting" | "offline";

/**
 * The fields of the device-roles presence summary (`AssistantDeviceCapabilities`,
 * owned by `codex/device-roles-memory-sync`) that routing reads. It is a
 * structural subset, so that type can be passed here unchanged once it merges.
 */
/** The presence capability fields routing reads, taken from the device-state contract. */
export type RoutingDeviceCapabilities = Pick<AssistantDeviceCapabilities, "hermesReady" | "localModelReady" | "alwaysOn" | "power">;

/** Narrow device view consumed by routing and the composer picker. */
export interface PickerDeviceCapabilities {
  deviceId: string;
  displayName: string;
  status: PickerDeviceStatus;
  isLocal: boolean;
  /** The device whose workspace this desktop currently routes chat through. */
  isConversationHost: boolean;
  /** Can run Hermes conversations (advertises the conversation host capability, or local Hermes is ready). */
  canHostConversations: boolean;
  assistantCapabilities?: RoutingDeviceCapabilities;
  /** Set only when this device can answer with its own qualified, tool-less model. */
  tinyModelHost?: TinyModelHostCapability;
}

export const targetSelectionSchema = z.object({
  deviceId: z.union([z.literal("auto"), z.string().trim().min(1).max(256)]),
  model: z.union([z.literal("auto"), hermesModelReferenceSchema]),
}).strict();
export type TargetSelection = z.infer<typeof targetSelectionSchema>;
export const AUTO_TARGET: TargetSelection = Object.freeze({ deviceId: "auto", model: "auto" }) as TargetSelection;

export type RouteFallbackReason = "offline" | "unknown_device" | "model_unavailable";

export interface RouteSuggestion {
  deviceId: string;
  /** `host_unreachable`: the current host is offline. `preferred_online`: the pinned computer is back. */
  reason: "host_unreachable" | "preferred_online";
}

export type ConversationRoute =
  | {
    status: "ready";
    /** Always the current conversation host: transcripts never move between hosts. */
    deviceId: string;
    targetStatus: PickerDeviceStatus;
    /** Undefined means "the device's Hermes default"; no override is sent. */
    model?: HermesModelReference;
    /** The model the turn is expected to use, for display only. */
    displayModel?: HermesModelReference;
    /** Assistant-mode turns keep Hermes' conversation assignment. */
    modelLocked: boolean;
    fallback?: { reason: RouteFallbackReason; requestedDeviceId?: string; requestedModel?: HermesModelReference };
    /** A one-click host switch the picker may offer. It is never performed automatically. */
    suggestion?: RouteSuggestion;
  }
  | { status: "unavailable"; reason: "no_host"; suggestion?: RouteSuggestion };

export interface ResolveConversationRouteInput {
  devices: readonly PickerDeviceCapabilities[];
  catalogs: Readonly<Record<string, DeviceModelCatalog | undefined>>;
  conversation?: TargetSelection;
  accountDefault?: TargetSelection;
  conversationMode?: "chat" | "assistant";
}

function usable(device: PickerDeviceCapabilities | undefined): device is PickerDeviceCapabilities {
  return Boolean(device && device.canHostConversations && device.status === "online");
}

/**
 * Pure, deterministic route decision for a turn. A prompt always goes to the
 * current conversation host; switching hosts belongs to the device-roles owner
 * and only happens when the user picks a computer. Every substitution carries a
 * `fallback` the UI must show, and an offline host yields a suggestion instead
 * of a silent move.
 */
export function resolveConversationRoute(input: ResolveConversationRouteInput): ConversationRoute {
  const byId = new Map(input.devices.map((device) => [device.deviceId, device]));
  const pick = <K extends keyof TargetSelection>(key: K): TargetSelection[K] | undefined => {
    const conversation = input.conversation?.[key];
    if (conversation !== undefined && conversation !== "auto") return conversation;
    const fallback = input.accountDefault?.[key];
    return fallback !== undefined && fallback !== "auto" ? fallback : undefined;
  };
  const requestedDeviceId = pick("deviceId") as string | undefined;
  const requestedModel = pick("model") as HermesModelReference | undefined;
  const host = input.devices.find((device) => device.isConversationHost);
  const best = bestHostDevice(input.devices, input.catalogs);

  let fallback: Extract<ConversationRoute, { status: "ready" }>["fallback"];
  let suggestion: RouteSuggestion | undefined;
  if (requestedDeviceId && requestedDeviceId !== host?.deviceId) {
    const requested = byId.get(requestedDeviceId);
    if (usable(requested)) suggestion = { deviceId: requested.deviceId, reason: "preferred_online" };
    else fallback = { reason: requested ? "offline" : "unknown_device", requestedDeviceId };
  }
  if (!suggestion && host && host.status !== "online" && best && best.deviceId !== host.deviceId) {
    suggestion = { deviceId: best.deviceId, reason: "host_unreachable" };
  }
  if (!host) {
    const offer = best ? { deviceId: best.deviceId, reason: "host_unreachable" as const } : undefined;
    return { status: "unavailable", reason: "no_host", ...(offer ? { suggestion: offer } : {}) };
  }

  const catalog = input.catalogs[host.deviceId];
  const modelLocked = input.conversationMode === "assistant";
  let model: HermesModelReference | undefined;
  if (requestedModel && !modelLocked) {
    // An unloaded catalog is not evidence of absence: the host validates the
    // reference against its own Hermes catalog and reports a substitution.
    if (!catalog || catalogHasReadyModel(catalog, requestedModel)) model = requestedModel;
    else fallback ??= { reason: "model_unavailable", requestedModel };
  }
  const displayModel = model
    ?? (modelLocked ? catalog?.assignments?.conversation : undefined)
    ?? catalog?.defaultChatModel
    ?? readyCatalogModels(catalog)[0];
  return {
    status: "ready",
    deviceId: host.deviceId,
    targetStatus: host.status,
    ...(model ? { model } : {}),
    ...(displayModel ? { displayModel } : {}),
    modelLocked,
    ...(fallback ? { fallback } : {}),
    ...(suggestion ? { suggestion } : {}),
  };
}

function hostScore(device: PickerDeviceCapabilities, catalog: DeviceModelCatalog | undefined): number {
  const capabilities = device.assistantCapabilities;
  return (device.isConversationHost ? 100_000 : 0)
    + ((capabilities?.hermesReady ?? true) ? 10_000 : 0)
    + (capabilities?.alwaysOn ? 1_000 : 0)
    + (capabilities?.power === "ac" ? 100 : capabilities?.power === "battery" ? -100 : 0)
    + (readyCatalogModels(catalog).length > 0 || capabilities?.localModelReady ? 10 : 0)
    + (device.isLocal ? 1 : 0);
}

/** The best online computer for a new chat: the current host, then a ready, always-on desktop. */
export function bestHostDevice(
  devices: readonly PickerDeviceCapabilities[],
  catalogs: Readonly<Record<string, DeviceModelCatalog | undefined>>,
): PickerDeviceCapabilities | undefined {
  return devices.filter(usable)
    .map((device) => ({ device, score: hostScore(device, catalogs[device.deviceId]) }))
    .sort((a, b) => b.score - a.score || (a.device.deviceId < b.device.deviceId ? -1 : 1))[0]?.device;
}

/** One human sentence for a route fallback or delivery delay, or undefined when nothing changed. */
export function describeConversationRoute(route: ConversationRoute, devices: readonly PickerDeviceCapabilities[]): string | undefined {
  const name = (deviceId: string | undefined) => devices.find((device) => device.deviceId === deviceId)?.displayName ?? "That computer";
  if (route.status === "unavailable") {
    return route.suggestion
      ? `No computer is hosting your chats. Use ${name(route.suggestion.deviceId)}?`
      : "No computer on this account is online. Your message stays in the composer.";
  }
  const host = name(route.deviceId);
  const fallback = route.fallback;
  if (fallback?.reason === "model_unavailable") {
    return `${fallback.requestedModel?.model ?? "That model"} isn't available on ${host}. Using its default model.`;
  }
  if (fallback) {
    return `${name(fallback.requestedDeviceId)} is ${fallback.reason === "offline" ? "offline" : "not on this account"}. Using ${host}.`;
  }
  if (route.targetStatus !== "online") {
    return `${host} is ${route.targetStatus === "connecting" ? "connecting" : "offline"}. Messages send when it reconnects.`;
  }
  if (route.suggestion?.reason === "preferred_online") {
    return `${name(route.suggestion.deviceId)} is online. This chat still runs on ${host}.`;
  }
  return undefined;
}

/** Human label for a model reference, e.g. "qwen3.8:27b". */
export function modelReferenceLabel(reference: HermesModelReference | undefined, catalog?: DeviceModelCatalog): string {
  if (!reference) return "Default model";
  const connection = catalog?.connections.find((entry) => entry.connectionId === reference.connectionId);
  return connection?.models.find((entry) => entry.model === reference.model)?.label ?? reference.model;
}

// ---------------------------------------------------------------------------
// Persistence: per conversation, with account-level defaults.

export const TARGET_SELECTION_MAX_CONVERSATIONS = 500;

const storedTargetsSchema = z.object({
  version: z.literal(1),
  defaults: targetSelectionSchema,
  conversations: z.record(z.string().min(1).max(256), targetSelectionSchema.extend({ usedAt: z.number().int().nonnegative() })),
}).strict();
type StoredTargets = z.infer<typeof storedTargetsSchema>;

export interface TargetSelectionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Device-local store keyed by account. Corrupt or foreign data resets to Auto
 * rather than blocking chat; writes are best-effort because storage may be
 * unavailable in a private WebView.
 */
export class ConversationTargetStore {
  private state: StoredTargets;
  private readonly key: string;

  constructor(private readonly storage: TargetSelectionStorage | undefined, accountId: string, private readonly now: () => number = Date.now) {
    this.key = `assistant.conversationTargets.v1:${accountId}`;
    this.state = this.load();
  }

  defaults(): TargetSelection {
    return this.state.defaults;
  }

  forConversation(conversationId: string | undefined): TargetSelection | undefined {
    if (!conversationId) return undefined;
    const entry = this.state.conversations[conversationId];
    return entry ? { deviceId: entry.deviceId, model: entry.model } : undefined;
  }

  /** The effective selection for a conversation; new chats inherit the account default. */
  effective(conversationId: string | undefined): TargetSelection {
    return this.forConversation(conversationId) ?? this.defaults();
  }

  /** Records a choice for the conversation and makes it the account default for new chats. */
  select(conversationId: string | undefined, selection: TargetSelection): void {
    const parsed = targetSelectionSchema.parse(selection);
    this.state.defaults = parsed;
    if (conversationId) this.remember(conversationId, parsed);
    this.save();
  }

  /** Pins the effective selection to a conversation created from a new chat, without changing defaults. */
  adopt(conversationId: string, selection: TargetSelection = this.defaults()): void {
    const current = this.state.conversations[conversationId];
    if (current && current.deviceId === selection.deviceId && (current.model === selection.model
      || (current.model !== "auto" && selection.model !== "auto" && sameModelReference(current.model, selection.model)))) return;
    this.remember(conversationId, targetSelectionSchema.parse(selection));
    this.save();
  }

  forget(conversationId: string): void {
    if (!(conversationId in this.state.conversations)) return;
    delete this.state.conversations[conversationId];
    this.save();
  }

  private remember(conversationId: string, selection: TargetSelection): void {
    this.state.conversations[conversationId] = { ...selection, usedAt: this.now() };
    const entries = Object.entries(this.state.conversations);
    if (entries.length > TARGET_SELECTION_MAX_CONVERSATIONS) {
      entries.sort((a, b) => b[1].usedAt - a[1].usedAt);
      this.state.conversations = Object.fromEntries(entries.slice(0, TARGET_SELECTION_MAX_CONVERSATIONS));
    }
  }

  private load(): StoredTargets {
    try {
      const raw = this.storage?.getItem(this.key);
      if (raw) return storedTargetsSchema.parse(JSON.parse(raw));
    } catch { /* reset to Auto */ }
    return { version: 1, defaults: { ...AUTO_TARGET }, conversations: {} };
  }

  private save(): void {
    try { this.storage?.setItem(this.key, JSON.stringify(this.state)); } catch { /* best effort */ }
  }
}

/** Builds the next team configuration for one Hermes purpose change. */
export function withPurposeAssignment(
  configuration: AssistantTeamConfiguration,
  purpose: ModelPurpose,
  reference: HermesModelReference,
): AssistantTeamConfiguration {
  const next = structuredClone(configuration);
  next.assignments = { ...next.assignments, [purpose]: reference };
  // An explicit vision choice stops inheriting the profile's main model.
  if (purpose === "vision") next.modelInheritance = { ...next.modelInheritance, vision: false };
  return next;
}

// ---------------------------------------------------------------------------
// Per-profile cross-device execution & explicit backup routing.

export type RoleExecutionDelegationMode = "local" | "fabric_delegate";

export type RoleRoutePrimaryFailureReason =
  | "primary_offline"
  | "primary_unknown_device"
  | "primary_model_unavailable";

export type RoleRouteUnavailableReason =
  | "unconfigured_profile"
  | RoleRoutePrimaryFailureReason
  | "backup_offline"
  | "backup_unknown_device"
  | "backup_model_unavailable"
  | "toolless_primary_not_allowed";

export type RoleExecutionRoute =
  | {
    status: "primary";
    profileId: string;
    deviceId: string;
    model: HermesModelReference;
    delegationMode: RoleExecutionDelegationMode;
    /** Present when a tool-less on-device model answers; the reply must show `notice`. */
    toolless?: true;
    notice?: string;
  }
  | {
    status: "backup_active";
    profileId: string;
    deviceId: string;
    model: HermesModelReference;
    delegationMode: RoleExecutionDelegationMode;
    primaryDeviceId: string;
    primaryModel: HermesModelReference;
    reason: RoleRoutePrimaryFailureReason;
    notice: string;
    toolless?: true;
  }
  | {
    status: "unavailable";
    profileId: string;
    primaryDeviceId?: string;
    backupDeviceId?: string;
    reason: RoleRouteUnavailableReason;
    notice: string;
  };

type ExecutionTargetEvaluation =
  | { ok: true; device: PickerDeviceCapabilities; delegationMode: RoleExecutionDelegationMode; toolless?: TinyModelHostCapability }
  | { ok: false; kind: "unknown_device" | "offline" | "model_unavailable"; device?: PickerDeviceCapabilities; detail?: string };

function evaluateExecutionTarget(
  target: RoleExecutionTarget,
  devices: readonly PickerDeviceCapabilities[],
  catalogs: Readonly<Record<string, DeviceModelCatalog | undefined>>,
): ExecutionTargetEvaluation {
  const device = devices.find((entry) => entry.deviceId === target.deviceId);
  if (!device) return { ok: false, kind: "unknown_device" };
  const tiny = device.tinyModelHost;
  if (tiny) {
    // A tool-less model answers only on its own device and only for its own
    // pinned model. It never receives work from another device.
    if (!sameModelReference(tiny.model, target.model) || !device.isLocal) {
      return { ok: false, kind: "model_unavailable", device };
    }
    if (device.status !== "online") return { ok: false, kind: "offline", device };
    if (!tiny.selectable) return { ok: false, kind: "model_unavailable", device, ...(tiny.reason ? { detail: tiny.reason } : {}) };
    return { ok: true, device, delegationMode: "local", toolless: tiny };
  }
  if (!device.canHostConversations || device.status !== "online") {
    return { ok: false, kind: "offline", device };
  }
  const catalog = catalogs[device.deviceId];
  if (catalog && !catalogHasReadyModel(catalog, target.model)) {
    return { ok: false, kind: "model_unavailable", device };
  }
  return {
    ok: true,
    device,
    delegationMode: device.isLocal ? "local" : "fabric_delegate",
  };
}

/** The visible label for a reply produced by a tool-less on-device model. */
export function toollessReplyNotice(tiny: Pick<TinyModelHostCapability, "deviceLabel">, cause?: string): string {
  return cause
    ? `${cause} — answered on ${tiny.deviceLabel} without tools.`
    : `Answered on ${tiny.deviceLabel} without tools.`;
}

function describePrimaryIssue(
  kind: "unknown_device" | "offline" | "model_unavailable",
  target: RoleExecutionTarget,
  device: PickerDeviceCapabilities | undefined,
  catalog: DeviceModelCatalog | undefined,
): string {
  const hostName = device?.displayName ?? target.deviceId;
  if (kind === "model_unavailable" && device?.tinyModelHost) {
    return (device.tinyModelHost.reason ?? `The on-device model is unavailable on ${device.tinyModelHost.deviceLabel}`).replace(/\.$/, "");
  }
  if (kind === "unknown_device") return `${hostName} is not enrolled on this account`;
  if (kind === "offline") return `${hostName} is ${device?.status === "connecting" ? "connecting" : "offline"}`;
  return `${modelReferenceLabel(target.model, catalog)} is unavailable on ${hostName}`;
}

/**
 * Resolves the active execution route for a single Hermes profile.
 * Preserves `automaticRemoteFallback: false`: failover ONLY occurs to an
 * explicitly user-configured `backup` target and ALWAYS surfaces a visible
 * status notice. Unconfigured hosts or cloud models are never substituted.
 */
export function resolveRoleExecutionRoute(
  profileId: string,
  routingConfig: RoleRoutingConfiguration | undefined,
  devices: readonly PickerDeviceCapabilities[],
  catalogs: Readonly<Record<string, DeviceModelCatalog | undefined>>,
): RoleExecutionRoute {
  const profileRoute = routingConfig?.profiles?.[profileId];
  if (!profileRoute) {
    return {
      status: "unavailable",
      profileId,
      reason: "unconfigured_profile",
      notice: `No host or model route is configured for ${profileId}.`,
    };
  }

  // A tool-less on-device model is never the primary for a capable profile,
  // and only becomes a lightweight primary through an explicit opt-in.
  const primaryDevice = devices.find((entry) => entry.deviceId === profileRoute.primary.deviceId);
  if ((primaryDevice?.tinyModelHost || isTinyModelReference(profileRoute.primary.model)) && (profileRoute.toollessPrimary !== "lightweight_conversation" || !profileAllowsToollessPrimary(profileId))) {
    return {
      status: "unavailable",
      profileId,
      primaryDeviceId: profileRoute.primary.deviceId,
      reason: "toolless_primary_not_allowed",
      notice: profileAllowsToollessPrimary(profileId)
        ? `The on-device model is only a primary for lightweight chat you turn on. Choose a desktop host for ${profileId}.`
        : `${profileId} needs Hermes tools, so its primary must be a desktop host.`,
    };
  }

  const primaryEval = evaluateExecutionTarget(profileRoute.primary, devices, catalogs);
  if (primaryEval.ok) {
    return {
      status: "primary",
      profileId,
      deviceId: primaryEval.device.deviceId,
      model: profileRoute.primary.model,
      delegationMode: primaryEval.delegationMode,
      ...(primaryEval.toolless ? { toolless: true as const, notice: toollessReplyNotice(primaryEval.toolless) } : {}),
    };
  }

  const primaryReason: RoleRoutePrimaryFailureReason = primaryEval.kind === "unknown_device"
    ? "primary_unknown_device"
    : primaryEval.kind === "offline"
      ? "primary_offline"
      : "primary_model_unavailable";
  const primarySummary = describePrimaryIssue(
    primaryEval.kind,
    profileRoute.primary,
    primaryEval.device,
    catalogs[profileRoute.primary.deviceId],
  );

  if (!profileRoute.backup) {
    return {
      status: "unavailable",
      profileId,
      primaryDeviceId: profileRoute.primary.deviceId,
      reason: primaryReason,
      notice: `${primarySummary}. No backup host is configured — waiting until it is available.`,
    };
  }

  const backupEval = evaluateExecutionTarget(profileRoute.backup, devices, catalogs);
  if (backupEval.ok) {
    const backupLabel = modelReferenceLabel(profileRoute.backup.model, catalogs[backupEval.device.deviceId]);
    return {
      status: "backup_active",
      profileId,
      deviceId: backupEval.device.deviceId,
      model: profileRoute.backup.model,
      delegationMode: backupEval.delegationMode,
      primaryDeviceId: profileRoute.primary.deviceId,
      primaryModel: profileRoute.primary.model,
      reason: primaryReason,
      ...(backupEval.toolless ? { toolless: true as const } : {}),
      notice: backupEval.toolless
        ? toollessReplyNotice(backupEval.toolless, primarySummary)
        : `${primarySummary}. Using configured backup ${backupEval.device.displayName} · ${backupLabel}.`,
    };
  }

  const backupReason: RoleRouteUnavailableReason = backupEval.kind === "unknown_device"
    ? "backup_unknown_device"
    : backupEval.kind === "offline"
      ? "backup_offline"
      : "backup_model_unavailable";
  const backupSummary = describePrimaryIssue(
    backupEval.kind,
    profileRoute.backup,
    backupEval.device,
    catalogs[profileRoute.backup.deviceId],
  );
  return {
    status: "unavailable",
    profileId,
    primaryDeviceId: profileRoute.primary.deviceId,
    backupDeviceId: profileRoute.backup.deviceId,
    reason: backupReason,
    notice: backupEval.device?.tinyModelHost
      ? `${primarySummary}. On-device backup: ${backupSummary}. Waiting until a configured host is ready.`
      : `${primarySummary}, and backup ${backupSummary}. Waiting until a configured host is ready.`,
  };
}
