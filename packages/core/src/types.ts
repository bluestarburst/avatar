export type RiskLevel = "low" | "medium" | "high" | "critical";

export type PermissionLevel = "read" | "write" | "actuate" | "admin";

export type PolicyMode = "allow" | "ask" | "deny";

export interface AssistantConfig {
  deviceId: string;
  displayName: string;
  openrtc: {
    /** Public app-specific key. Production endpoints and app identity derive from it. */
    apiKey?: string;
    credentialSource: "env" | "file" | "platform-keychain";
    /** Hosted control plane over the OpenRTC network, or single-process in-memory mesh. Defaults to hosted when OPENRTC_API_KEY is set. */
    transport?: "hosted" | "in-memory";
  };
  policy: HostPolicy;
  llm: {
    preferred: "local" | "cloud" | "auto";
    localProvider?: "ollama" | "lmstudio" | "custom";
    cloudProvider?: string;
    hermes?: {
      provider?: string;
      model?: string;
      baseUrl?: string;
      apiKeyEnv?: string;
      /**
       * Prefer apiKeyEnv for real secrets. apiKey exists for platform keychain
       * bridges that inject a short-lived value at runtime without touching disk.
       */
      apiKey?: string;
      apiMode?: "chat_completions" | "codex_responses" | "anthropic_messages";
      contextLength?: number;
      ollamaNumCtx?: number;
      maxTokens?: number;
    };
  };
}

export interface HostPolicy {
  allowShell: boolean;
  allowFilesystemRoots: string[];
  allowCamera: PolicyMode;
  allowMicrophone: PolicyMode;
  allowComputerUse: PolicyMode;
  allowBrowserUse: PolicyMode;
  requireHumanApprovalFor: string[];
}

export interface DeviceRecord {
  assistantCapabilities?: import("./conversation/deviceState.js").AssistantDeviceCapabilities;
  deviceId: string;
  displayName: string;
  platform: NodeJS.Platform | "browser" | "ios" | "android";
  arch: string;
  hostname: string;
  trust: "local" | "paired" | "untrusted";
  lastSeenAt: string;
  capabilities: CapabilityRecord[];
}

export interface CapabilityRecord {
  id: string;
  label: string;
  kind: "client" | "host" | "hook" | "llm" | "memory" | "hardware";
  permissions: PermissionLevel[];
  risk: RiskLevel;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  policy: PolicyMode;
  source: string;
  staleAfterMs: number;
  observedAt: string;
}
