import type { HermesModelReference, RoleRoutingConfiguration } from "./assistantRoles.js";
import type { DeviceModelCatalog } from "./modelCatalog.js";
import { roleExecuteResultSchema, type RoleExecuteResult } from "./protocol.js";
import { HarnessRpcError } from "./rpcClient.js";
import {
  modelReferenceLabel,
  resolveRoleExecutionRoute,
  toollessReplyNotice,
  type PickerDeviceCapabilities,
  type RoleExecutionDelegationMode,
} from "./targetRouting.js";

export interface RoleExecutionCallInput {
  profileId: string;
  deviceId: string;
  prompt: string;
  model: HermesModelReference;
}

export interface RoleExecutionExecutors {
  executeLocal: (input: RoleExecutionCallInput) => Promise<RoleExecuteResult>;
  executeRemote: (input: RoleExecutionCallInput) => Promise<RoleExecuteResult>;
}

export type RoleDispatchOutcome =
  | {
      status: "primary";
      profileId: string;
      executedOnDeviceId: string;
      delegationMode: RoleExecutionDelegationMode;
      modelUsed: HermesModelReference;
      replyText: string;
      latencyMs: number;
      servedContextTokens?: number;
      /** Present when a tool-less on-device model answered; show `notice` with the reply. */
      toolless?: true;
      notice?: string;
    }
  | {
      status: "backup_active";
      profileId: string;
      executedOnDeviceId: string;
      delegationMode: RoleExecutionDelegationMode;
      modelUsed: HermesModelReference;
      replyText: string;
      latencyMs: number;
      servedContextTokens?: number;
      primaryDeviceId: string;
      primaryModel: HermesModelReference;
      primaryFailureReason: string;
      backupNotice: string;
      toolless?: true;
    }
  | {
      status: "unavailable";
      profileId: string;
      reason: string;
      notice: string;
    };

const OFFLINE_ERROR_PATTERN = /offline|unreachable|timed?\s*out|timeout|disconnect|not connected|connection\s+(?:lost|closed|refused|reset)|stopped|closed|enrollment|unavailable|network|econnrefused|ehostunreach|enetunreach/i;

/**
 * Identifies transport / host-reachability failures that may trigger failover
 * to an explicitly user-configured backup host. Policy, permission, and
 * validation rejections are NOT treated as offline transport errors.
 */
export function isOfflineTransportError(error: unknown): boolean {
  if (error instanceof HarnessRpcError) {
    // No result envelope means send failure, client close, or RPC timeout.
    if (!error.result) return true;
    if (error.result.status === "expired") return true;
    if (error.result.status === "revoked" || error.result.status === "rejected") return false;
    return OFFLINE_ERROR_PATTERN.test(error.message);
  }
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    if (typeof code === "string" && OFFLINE_ERROR_PATTERN.test(code)) return true;
    return OFFLINE_ERROR_PATTERN.test(error.message);
  }
  return typeof error === "string" && OFFLINE_ERROR_PATTERN.test(error);
}

function runOnTarget(
  delegationMode: RoleExecutionDelegationMode,
  executors: RoleExecutionExecutors,
  input: RoleExecutionCallInput,
): Promise<RoleExecuteResult> {
  return delegationMode === "local"
    ? executors.executeLocal(input)
    : executors.executeRemote(input);
}

/**
 * Pure, fail-closed dispatcher for per-profile role execution across local and
 * enrolled remote hosts.
 *
 * Preserves `automaticRemoteFallback: false`: failover ONLY occurs to an
 * explicitly user-configured `backup` target (both when the primary host is
 * already offline and when a primary call fails mid-flight due to an
 * offline/unreachable/timeout error) and ALWAYS surfaces a visible
 * `backupNotice`. Never substitutes an unconfigured host or cloud model.
 */
export async function executeRoleWithBackup(
  profileId: string,
  prompt: string,
  routingConfig: RoleRoutingConfiguration | undefined,
  devices: readonly PickerDeviceCapabilities[],
  catalogs: Readonly<Record<string, DeviceModelCatalog | undefined>>,
  executors: RoleExecutionExecutors,
): Promise<RoleDispatchOutcome> {
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt) {
    return {
      status: "unavailable",
      profileId,
      reason: "empty_prompt",
      notice: "Cannot dispatch an empty prompt.",
    };
  }

  const resolved = resolveRoleExecutionRoute(profileId, routingConfig, devices, catalogs);

  if (resolved.status === "unavailable") {
    return {
      status: "unavailable",
      profileId,
      reason: resolved.reason,
      notice: resolved.notice,
    };
  }

  if (resolved.status === "backup_active") {
    try {
      const raw = await runOnTarget(resolved.delegationMode, executors, {
        profileId,
        deviceId: resolved.deviceId,
        prompt: trimmedPrompt,
        model: resolved.model,
      });
      const result = roleExecuteResultSchema.parse(raw);
      return {
        status: "backup_active",
        profileId,
        executedOnDeviceId: resolved.deviceId,
        delegationMode: resolved.delegationMode,
        modelUsed: result.modelUsed,
        replyText: result.replyText,
        latencyMs: result.latencyMs,
        ...(result.servedContextTokens !== undefined ? { servedContextTokens: result.servedContextTokens } : {}),
        primaryDeviceId: resolved.primaryDeviceId,
        primaryModel: resolved.primaryModel,
        primaryFailureReason: resolved.reason,
        backupNotice: resolved.notice,
        ...(resolved.toolless ? { toolless: true as const } : {}),
      };
    } catch (error) {
      const backupHostName = devices.find((d) => d.deviceId === resolved.deviceId)?.displayName ?? resolved.deviceId;
      const detail = error instanceof Error ? error.message : String(error);
      return {
        status: "unavailable",
        profileId,
        reason: "backup_execution_failed",
        notice: `${resolved.notice} Backup execution on ${backupHostName} also failed: ${detail}`,
      };
    }
  }

  // Primary route is online & ready: attempt execution on primary.
  try {
    const raw = await runOnTarget(resolved.delegationMode, executors, {
      profileId,
      deviceId: resolved.deviceId,
      prompt: trimmedPrompt,
      model: resolved.model,
    });
    const result = roleExecuteResultSchema.parse(raw);
    return {
      status: "primary",
      profileId,
      executedOnDeviceId: resolved.deviceId,
      delegationMode: resolved.delegationMode,
      modelUsed: result.modelUsed,
      replyText: result.replyText,
      latencyMs: result.latencyMs,
      ...(result.servedContextTokens !== undefined ? { servedContextTokens: result.servedContextTokens } : {}),
      ...(resolved.toolless ? { toolless: true as const } : {}),
      ...(resolved.notice ? { notice: resolved.notice } : {}),
    };
  } catch (error) {
    // A tool-less primary is this device itself; there is no transport to fail over from.
    if (resolved.toolless || !isOfflineTransportError(error)) {
      throw error;
    }

    const primaryHostName = devices.find((d) => d.deviceId === resolved.deviceId)?.displayName ?? resolved.deviceId;
    const primaryFailureReason = error instanceof Error && error.message
      ? `primary_midflight_offline: ${error.message}`
      : "primary_midflight_offline";

    const profileRoute = routingConfig?.profiles?.[profileId];
    if (!profileRoute?.backup) {
      return {
        status: "unavailable",
        profileId,
        reason: "primary_midflight_offline",
        notice: `${primaryHostName} became unreachable during execution. No backup host is configured — waiting until it is online.`,
      };
    }

    // Re-resolve with the failed primary device marked offline to verify the
    // explicit backup target is online and ready (never an unconfigured host).
    const devicesWithPrimaryOffline = devices.map((device) => (
      device.deviceId === resolved.deviceId
        ? { ...device, status: "offline" as const }
        : device
    ));
    const fallbackRoute = resolveRoleExecutionRoute(profileId, routingConfig, devicesWithPrimaryOffline, catalogs);
    if (fallbackRoute.status !== "backup_active") {
      return {
        status: "unavailable",
        profileId,
        reason: fallbackRoute.status === "unavailable" ? fallbackRoute.reason : "backup_unavailable",
        notice: `${primaryHostName} became unreachable during execution, and the configured backup host is unavailable.`,
      };
    }

    const backupDevice = devices.find((d) => d.deviceId === fallbackRoute.deviceId);
    const backupHostName = backupDevice?.displayName ?? fallbackRoute.deviceId;
    const backupModelLabel = modelReferenceLabel(fallbackRoute.model, catalogs[fallbackRoute.deviceId]);
    const backupNotice = fallbackRoute.toolless && backupDevice?.tinyModelHost
      ? toollessReplyNotice(backupDevice.tinyModelHost, `${primaryHostName} became unreachable`)
      : `${primaryHostName} became unreachable during execution. Using configured backup ${backupHostName} · ${backupModelLabel}.`;

    try {
      const backupRaw = await runOnTarget(fallbackRoute.delegationMode, executors, {
        profileId,
        deviceId: fallbackRoute.deviceId,
        prompt: trimmedPrompt,
        model: fallbackRoute.model,
      });
      const backupResult = roleExecuteResultSchema.parse(backupRaw);
      return {
        status: "backup_active",
        profileId,
        executedOnDeviceId: fallbackRoute.deviceId,
        delegationMode: fallbackRoute.delegationMode,
        modelUsed: backupResult.modelUsed,
        replyText: backupResult.replyText,
        latencyMs: backupResult.latencyMs,
        ...(backupResult.servedContextTokens !== undefined ? { servedContextTokens: backupResult.servedContextTokens } : {}),
        primaryDeviceId: resolved.deviceId,
        primaryModel: resolved.model,
        primaryFailureReason,
        backupNotice,
        ...(fallbackRoute.toolless ? { toolless: true as const } : {}),
      };
    } catch (backupError) {
      const detail = backupError instanceof Error ? backupError.message : String(backupError);
      return {
        status: "unavailable",
        profileId,
        reason: "backup_execution_failed",
        notice: `${backupNotice} Backup execution failed: ${detail}`,
      };
    }
  }
}
