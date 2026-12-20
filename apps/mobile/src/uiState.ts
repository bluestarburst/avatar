import type { BrowserMeshSnapshot } from "@assistant/core/browser";
import type { BrowserChatMessage } from "./browserMeshChat.js";

export interface UiDevice {
  id: string;
  name: string;
  status: "online" | "offline";
  hasLlm: boolean;
  routable: boolean;
}

export interface UiMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
}

export interface MobileUiState {
  devices: UiDevice[];
  selectedDeviceId?: string;
  messages: UiMessage[];
}

export type MobileMeshView = BrowserMeshSnapshot & {
  selectedDeviceId?: string;
  messages: BrowserChatMessage[];
};

export const initialMobileUiState: MobileUiState = {
  devices: [],
  selectedDeviceId: undefined,
  messages: []
};

export function addAssistantMessage(state: MobileUiState, text: string): MobileUiState {
  return {
    ...state,
    messages: [...state.messages, { id: `assistant-${state.messages.length}`, role: "assistant", text }]
  };
}

export function addSystemMessage(state: MobileUiState, text: string): MobileUiState {
  return {
    ...state,
    messages: [...state.messages, { id: `system-${state.messages.length}`, role: "system", text }]
  };
}

export function projectMobileUiFromMesh(state: MobileUiState, view: MobileMeshView): MobileUiState {
  const devicesById = new Map<string, UiDevice>();
  for (const device of view.connectedDevices) {
    devicesById.set(device.deviceId, {
      id: device.deviceId,
      name: device.displayName,
      status: "online",
      hasLlm: device.capabilities.some((capability) => capability.id === "assistant.conversation.v1"),
      routable: true
    });
  }
  for (const candidate of view.conversationHostCandidates ?? []) {
    if (devicesById.has(candidate.deviceId)) continue;
    devicesById.set(candidate.deviceId, {
      id: candidate.deviceId,
      name: candidate.displayName,
      status: "online",
      hasLlm: candidate.capabilities.some((capability) => capability.id === "assistant.conversation.v1"),
      routable: false
    });
  }
  const next: MobileUiState = {
    ...state,
    selectedDeviceId: view.selectedDeviceId,
    devices: [...devicesById.values()],
    messages: [
      ...initialMobileUiState.messages,
      ...view.messages.map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text
      }))
    ]
  };

  // No-op identical mesh snapshots so React does not churn the focused mobile composer.
  return mobileUiStateEquals(state, next) ? state : next;
}

function mobileUiStateEquals(left: MobileUiState, right: MobileUiState): boolean {
  if (left.selectedDeviceId !== right.selectedDeviceId) {
    return false;
  }
  if (left.devices.length !== right.devices.length || left.messages.length !== right.messages.length) {
    return false;
  }
  return left.devices.every((device, index) => {
    const other = right.devices[index];
    return device.id === other?.id
      && device.name === other.name
      && device.status === other.status
      && device.hasLlm === other.hasLlm
      && device.routable === other.routable;
  }) && left.messages.every((message, index) => {
    const other = right.messages[index];
    return message.id === other?.id
      && message.role === other.role
      && message.text === other.text;
  });
}
