/** Discord is a native Hermes messaging channel, not an Assistant bot runtime. */
export interface HermesDiscordStatus {
  supported: boolean;
  enabled: boolean;
  configured: boolean;
  connected: boolean;
  state: string;
  botTokenSet: boolean;
  allowedUserIds: string[];
  error?: string;
}

export interface HermesDiscordConfiguration {
  enabled: boolean;
  /** Write-only. Omit to keep the credential already stored by Hermes. */
  botToken?: string;
  allowedUserIds?: string[];
}

export interface HermesDiscordGateway {
  /** Optional for older Hermes hosts. Preparation never joins a call. */
  voice?: {
    status(): Promise<HermesDiscordVoiceStatus>;
    prepare(observation?: HermesDiscordObservation): Promise<{ voice: HermesDiscordVoiceStatus; gateway: HermesDiscordChange }>;
  };
  status(): Promise<HermesDiscordStatus>;
  configure(configuration: HermesDiscordConfiguration, observation?: HermesDiscordObservation): Promise<HermesDiscordChange>;
  restart(observation?: HermesDiscordObservation): Promise<HermesDiscordChange>;
  check(): Promise<{ status: HermesDiscordStatus; message: string }>;
}

export interface HermesDiscordVoiceStatus {
  prepared: boolean;
  provider: "omnivoice" | "pocket" | null;
  stt: string;
  issues: string[];
}

export interface HermesDiscordObservation {
  signal?: AbortSignal;
  onProgress?: (phase: "saving" | "restarting" | "connecting") => void;
}

export interface HermesDiscordChange {
  status: HermesDiscordStatus;
  restarting: boolean;
  outcome: "connected" | "disabled" | "failed" | "pending";
  message: string;
}

export function discordStatusFromNative(value: unknown): HermesDiscordStatus {
  const platforms = (value as { platforms?: unknown })?.platforms;
  const raw = Array.isArray(platforms) ? platforms.find(item => item?.id === "discord") : undefined;
  if (!raw) return { supported: false, enabled: false, configured: false, connected: false,
    state: "unavailable", botTokenSet: false, allowedUserIds: [] };
  const fields = Array.isArray(raw.env_vars) ? raw.env_vars : [];
  const allowed = fields.find((field: { key: string }) => field.key === "DISCORD_ALLOWED_USERS");
  return {
    supported: true, enabled: raw.enabled === true, configured: raw.configured === true,
    connected: raw.gateway_running === true && raw.enabled === true && raw.state === "connected",
    state: typeof raw.state === "string" ? raw.state : "unknown",
    botTokenSet: fields.some((field: { key: string; is_set?: boolean }) => field.key === "DISCORD_BOT_TOKEN" && field.is_set === true),
    allowedUserIds: typeof allowed?.value === "string" ? allowed.value.split(",").map((id: string) => id.trim()).filter(Boolean) : [],
    ...(typeof raw.error_message === "string" && raw.error_message ? { error: raw.error_message } : {}),
  };
}

export function discordConfigurationEnv(input: HermesDiscordConfiguration): Record<string, string> {
  const env: Record<string, string> = {};
  if (input.botToken !== undefined) {
    const token = input.botToken.trim();
    if (!token || token.length > 4096 || /\s/u.test(token)) throw new Error("Enter the complete Discord bot token.");
    env.DISCORD_BOT_TOKEN = token;
  }
  if (input.allowedUserIds !== undefined) {
    const users = [...new Set(input.allowedUserIds.map(id => id.trim()))];
    if (!users.length || users.some(id => !/^\d{5,25}$/u.test(id)) || users.join(",").length > 2048) {
      throw new Error("Enter comma-separated numeric Discord user IDs.");
    }
    env.DISCORD_ALLOWED_USERS = users.join(",");
  }
  return env;
}
