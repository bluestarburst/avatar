import type { HermesConnection, HermesModelsResult, HermesProviderRecovery } from "@assistant/adapters/browser";

/** Prefer structured recovery from Hermes; never invent credential state. */
export function primaryProviderRecovery(result: Pick<HermesModelsResult, "providerRecovery" | "connections" | "configuration" | "reason" | "nextAction" | "connectionId">): HermesProviderRecovery | undefined {
  if (result.providerRecovery?.[0]) return result.providerRecovery[0];
  const assigned = new Set(Object.values(result.configuration?.assignments ?? {}).map(ref => ref.connectionId));
  const broken = result.connections?.find(item => assigned.has(item.id) && (item.health === "expired" || item.health === "not_configured"
    || (item.health === "disconnected" && item.authentication !== "local")));
  if (!broken) return undefined;
  return {
    purpose: "conversation",
    connectionId: broken.id,
    provider: broken.provider,
    name: broken.name,
    health: broken.health,
    reason: broken.reason ?? result.reason,
    nextAction: broken.nextAction ?? result.nextAction,
  };
}

export function connectionStatusLabel(connection: Pick<HermesConnection, "health" | "configured" | "authentication">): string {
  if (connection.health === "signed_in" || (connection.configured && connection.health === "configured")) return "Signed in";
  if (connection.health === "expired") return "Expired";
  if (connection.health === "not_configured") return connection.authentication === "oauth" ? "Not signed in" : "Not configured";
  if (connection.authentication === "local") return "Local";
  return connection.configured ? "Connected" : "Not connected";
}

export function connectionBadgeVariant(connection: Pick<HermesConnection, "health" | "configured">): "success" | "warning" | "secondary" | "error" {
  if (connection.health === "expired") return "error";
  if (connection.health === "signed_in" || (connection.configured && connection.health !== "not_configured")) return "success";
  if (connection.health === "not_configured") return "warning";
  return "secondary";
}

export function providerRecoveryMessage(recovery: Pick<HermesProviderRecovery, "reason" | "nextAction" | "name" | "health">): string {
  if (recovery.reason) return recovery.reason;
  if (recovery.health === "expired") return `${recovery.name} sign-in expired — Sign in again`;
  return `${recovery.name} is not configured — Choose another model`;
}
