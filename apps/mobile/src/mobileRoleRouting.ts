import {
  WORK_TYPE_HERMES_BINDING,
  executeRoleWithBackup,
  isTinyModelReference,
  roleExecuteResultSchema,
  roleRoutingConfigurationSchema,
  type DeviceModelCatalog,
  type HermesModelReference,
  type PickerDeviceCapabilities,
  type ProfileRoleRoute,
  type RoleDispatchOutcome,
  type RoleExecuteResult,
  type RoleExecutionCallInput,
  type RoleRoutingConfiguration,
  type TinyModelHostCapability,
} from "@assistant/core/harness-fleet";
import type { OnDeviceGeneration, OnDeviceModelClient } from "./onDeviceModel.js";

export const EMPTY_MOBILE_ROLE_ROUTING: RoleRoutingConfiguration = Object.freeze({ version: 1, profiles: {} }) as RoleRoutingConfiguration;

export interface MobileRoleRoutingStorage {
  loadRoleRouting(): Promise<RoleRoutingConfiguration | undefined>;
  saveRoleRouting(routing: RoleRoutingConfiguration): Promise<void>;
}

export interface MobileRoutingHost {
  deviceId: string;
  displayName: string;
  online: boolean;
}

/**
 * The devices a phone may route a profile turn to: its enrolled desktop host,
 * and itself only through the tool-less capability flag. The phone never
 * advertises `canHostConversations`, so it can never host Hermes work.
 */
export function mobileRoutingDevices(
  host: MobileRoutingHost | undefined,
  phoneDeviceId: string,
  tiny: TinyModelHostCapability | undefined,
): PickerDeviceCapabilities[] {
  const devices: PickerDeviceCapabilities[] = [];
  if (host) {
    devices.push({
      deviceId: host.deviceId,
      displayName: host.displayName,
      status: host.online ? "online" : "offline",
      isLocal: false,
      isConversationHost: true,
      canHostConversations: true,
    });
  }
  if (tiny) {
    devices.push({
      deviceId: phoneDeviceId,
      displayName: tiny.deviceLabel.replace(/^this /, "This "),
      status: "online",
      isLocal: true,
      isConversationHost: false,
      canHostConversations: false,
      tinyModelHost: tiny,
    });
  }
  return devices;
}

/** The desktop model a profile uses by default: its Hermes purpose assignment, then the host's chat default. */
export function defaultDesktopModel(profileId: string, catalog: DeviceModelCatalog | undefined): HermesModelReference | undefined {
  const binding = Object.values(WORK_TYPE_HERMES_BINDING).find((entry) => entry.profileId === profileId && entry.purpose !== "workers");
  return (binding ? catalog?.assignments?.[binding.purpose] : undefined)
    ?? catalog?.assignments?.workers
    ?? catalog?.defaultChatModel;
}

/**
 * Stored choices plus the default for every other profile: its primary is the
 * enrolled desktop host, with no backup. Stored routes are kept as chosen.
 */
export function effectiveMobileRoleRouting(
  stored: RoleRoutingConfiguration | undefined,
  profileIds: readonly string[],
  host: MobileRoutingHost | undefined,
  hostCatalog: DeviceModelCatalog | undefined,
): RoleRoutingConfiguration {
  const profiles: Record<string, ProfileRoleRoute> = { ...stored?.profiles };
  for (const profileId of profileIds) {
    if (profiles[profileId] || !host) continue;
    const model = defaultDesktopModel(profileId, hostCatalog);
    if (model) profiles[profileId] = { primary: { deviceId: host.deviceId, model } };
  }
  return roleRoutingConfigurationSchema.parse({ version: 1, profiles });
}

/** Returns a new configuration with one profile's route replaced, or removed when `route` is undefined. */
export function withProfileRoute(
  routing: RoleRoutingConfiguration | undefined,
  profileId: string,
  route: ProfileRoleRoute | undefined,
): RoleRoutingConfiguration {
  const profiles = { ...routing?.profiles };
  if (route) profiles[profileId] = route;
  else delete profiles[profileId];
  return roleRoutingConfigurationSchema.parse({ version: 1, profiles });
}

/** A phone primary is always the explicit lightweight-conversation opt-in. */
export function profileRouteFor(
  primary: ProfileRoleRoute["primary"],
  backup: ProfileRoleRoute["backup"] | undefined,
): ProfileRoleRoute {
  return {
    primary,
    ...(backup ? { backup } : {}),
    ...(isTinyModelReference(primary.model) ? { toollessPrimary: "lightweight_conversation" as const } : {}),
  };
}

export type MobileRoleDispatchOutcome = RoleDispatchOutcome & { generation?: OnDeviceGeneration };

export interface MobileRoleDispatchInput {
  profileId: string;
  prompt: string;
  routing: RoleRoutingConfiguration | undefined;
  devices: readonly PickerDeviceCapabilities[];
  catalogs: Readonly<Record<string, DeviceModelCatalog | undefined>>;
  phoneDeviceId: string;
  /** `role.execute` over `assistant.harness.v1` to the enrolled desktop host. */
  executeRemote(input: RoleExecutionCallInput): Promise<RoleExecuteResult>;
  onDevice: Pick<OnDeviceModelClient, "generate">;
  onDelta?(text: string): void;
}

/**
 * Dispatches one profile role turn exactly as desktop does, through PR #111's
 * `executeRoleWithBackup`. Remote turns go to the desktop's Hermes; the only
 * local executor is the tool-less on-device model, so no tool or agent loop
 * runs on the phone.
 */
export async function dispatchMobileProfileRoleTurn(input: MobileRoleDispatchInput): Promise<MobileRoleDispatchOutcome> {
  let generation: OnDeviceGeneration | undefined;
  const outcome = await executeRoleWithBackup(input.profileId, input.prompt, input.routing, input.devices, input.catalogs, {
    executeRemote: input.executeRemote,
    executeLocal: async ({ profileId, deviceId, prompt, model }) => {
      if (deviceId !== input.phoneDeviceId || !isTinyModelReference(model)) {
        throw new Error("Only the on-device model can answer on this phone.");
      }
      generation = await input.onDevice.generate(prompt, input.onDelta);
      return roleExecuteResultSchema.parse({
        profileId,
        hostDeviceId: deviceId,
        modelUsed: model,
        replyText: generation.replyText,
        latencyMs: generation.latencyMs,
        servedContextTokens: generation.servedContextTokens,
      });
    },
  });
  return generation && outcome.status !== "unavailable" ? { ...outcome, generation } : outcome;
}

/** One line to show with a reply, naming where it ran. */
export function mobileRoleOutcomeLabel(outcome: RoleDispatchOutcome): string | undefined {
  if (outcome.status === "unavailable") return outcome.notice;
  if (outcome.status === "backup_active") return outcome.backupNotice;
  return outcome.notice;
}
