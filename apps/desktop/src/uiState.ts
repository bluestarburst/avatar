import type { BrowserMeshSnapshot } from "@assistant/core/browser";
import type { ReplyMetrics } from "@assistant/core/conversation";
import { curatedOllamaModels } from "@assistant/core/harness-fleet";

export interface UiDevice {
  id: string;
  name: string;
  status: "online" | "offline";
  capabilities: string[];
}

export interface UiMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  route?: string | null;
  executorDeviceName?: string | null;
  metrics?: ReplyMetrics | null;
}

export interface UiModelOption {
  id: string;
  label: string;
  recommended: boolean;
  available: boolean;
  minimumMemoryGb: number;
  /** Download size, used with free storage to decide whether the model is offered. */
  downloadBytes?: number;
  /** The lowest Ollama server that serves this model. */
  minimumOllamaVersion?: string;
  /** Keep the source tag out of pickers until setup verifies it and creates the Hermes alias. */
  requiresSetupVerification?: boolean;
}

export type LlmSetupLogLevel = "info" | "success" | "error";

export interface LlmSetupLogEntry {
  id: string;
  level: LlmSetupLogLevel;
  text: string;
  at: string;
}

export interface DesktopUiState {
  devices: UiDevice[];
  models: UiModelOption[];
  selectedModel: string;
  modelProvider: "ollama" | "external";
  systemMemoryGb?: number;
  ollamaStatus: "checking" | "missing" | "available" | "installing" | "ready";
  hermesStatus: "checking" | "missing" | "installing" | "ready" | "error";
  llmSetupLogs: LlmSetupLogEntry[];
  messages: UiMessage[];
}

/** Curated Ollama tags, from the shared local model families. */
export const desktopModelCatalog: readonly Omit<UiModelOption, "recommended" | "available">[] = curatedOllamaModels()
  .map(({ verifyOnSetup, ...model }) => ({ ...model, ...(verifyOnSetup ? { requiresSetupVerification: true } : {}) }));

export const initialDesktopUiState: DesktopUiState = {
  devices: [],
  models: desktopModelCatalog.map((model) => ({
    ...model,
    recommended: model.id === "qwen3.5:0.8b",
    available: false
  })),
  selectedModel: "qwen3.5:0.8b",
  modelProvider: "ollama",
  ollamaStatus: "checking",
  hermesStatus: "checking",
  llmSetupLogs: [],
  messages: []
};

export function addLlmSetupLog(
  state: DesktopUiState,
  level: LlmSetupLogLevel,
  text: string,
  at = new Date().toISOString(),
): DesktopUiState {
  return {
    ...state,
    llmSetupLogs: [
      ...state.llmSetupLogs,
      {
        id: `llm-setup-${state.llmSetupLogs.length}`,
        level,
        text,
        at,
      },
    ].slice(-12),
  };
}

export function projectDesktopUiFromMesh(state: DesktopUiState, snapshot: BrowserMeshSnapshot): DesktopUiState {
  const next: DesktopUiState = {
    ...state,
    devices: [snapshot.localDevice, ...snapshot.connectedDevices].map((device) => ({
      id: device.deviceId,
      name: device.displayName,
      status: "online",
      capabilities: device.capabilities.map((capability) => capability.id),
    })),
  };
  return desktopUiStateEquals(state, next) ? state : next;
}

export function addUserMessage(state: DesktopUiState, text: string): DesktopUiState {
  return {
    ...state,
    messages: [...state.messages, { id: `user-${state.messages.length}`, role: "user", text }]
  };
}

export function addAssistantMessage(state: DesktopUiState, text: string): DesktopUiState {
  return {
    ...state,
    messages: [...state.messages, { id: `assistant-${state.messages.length}`, role: "assistant", text }]
  };
}

export function addStreamingAssistantMessage(state: DesktopUiState, id: string): DesktopUiState {
  return {
    ...state,
    messages: [...state.messages, { id, role: "assistant", text: "" }]
  };
}

export function appendStreamingAssistantText(state: DesktopUiState, id: string, text: string): DesktopUiState {
  return {
    ...state,
    messages: state.messages.map((message) => message.id === id
      ? { ...message, text: message.text + text }
      : message)
  };
}

export function finishStreamingAssistantMessage(
  state: DesktopUiState,
  id: string,
  fallback: string,
  meta?: { route?: string | null; executorDeviceName?: string | null; metrics?: ReplyMetrics | null },
): DesktopUiState {
  return {
    ...state,
    messages: state.messages.map((message) => {
      if (message.id !== id) return message;
      const text = message.text.trim() ? message.text : fallback;
      return {
        ...message,
        text,
        ...(meta?.route !== undefined ? { route: meta.route } : {}),
        ...(meta?.executorDeviceName !== undefined ? { executorDeviceName: meta.executorDeviceName } : {}),
        ...(meta?.metrics !== undefined ? { metrics: meta.metrics } : {}),
      };
    })
  };
}

export function addSystemMessage(state: DesktopUiState, text: string): DesktopUiState {
  return {
    ...state,
    messages: [...state.messages, { id: `system-${state.messages.length}`, role: "system", text }]
  };
}

function desktopUiStateEquals(left: DesktopUiState, right: DesktopUiState): boolean {
  if (
    left.selectedModel !== right.selectedModel
    || left.systemMemoryGb !== right.systemMemoryGb
    || left.ollamaStatus !== right.ollamaStatus
    || left.hermesStatus !== right.hermesStatus
    || left.devices.length !== right.devices.length
    || left.messages.length !== right.messages.length
    || left.llmSetupLogs.length !== right.llmSetupLogs.length
    || left.models.length !== right.models.length
  ) {
    return false;
  }
  return left.devices.every((device, index) => {
    const other = right.devices[index];
    return device.id === other?.id
      && device.name === other.name
      && device.status === other.status
      && device.capabilities.join("\u0000") === other.capabilities.join("\u0000");
  }) && left.models.every((model, index) => {
    const other = right.models[index];
    return model.id === other?.id
      && model.label === other.label
      && model.recommended === other.recommended
      && model.available === other.available
      && model.minimumMemoryGb === other.minimumMemoryGb;
  }) && left.messages.every((message, index) => {
    const other = right.messages[index];
    return message.id === other?.id
      && message.role === other.role
      && message.text === other.text;
  }) && left.llmSetupLogs.every((entry, index) => {
    const other = right.llmSetupLogs[index];
    return entry.id === other?.id
      && entry.level === other.level
      && entry.text === other.text
      && entry.at === other.at;
  });
}
