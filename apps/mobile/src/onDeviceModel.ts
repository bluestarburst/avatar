import { Channel, invoke } from "@tauri-apps/api/core";
import {
  evaluateTinyModelHost,
  type TinyModelHostCapability,
  type TinyModelNativeStatus,
  type TinyModelQualification,
} from "@assistant/core/harness-fleet";
import { loadTinyModelWiringOverride } from "./runtimeE2eConfig.js";

/** Status of this phone's single tool-less model, as reported by the native plugin. */
export interface OnDeviceModelStatus extends TinyModelNativeStatus {
  model: TinyModelNativeStatus["model"] & { repo: string; revision: string; file: string };
  availableRamSource?: string;
  appMemoryBytes?: number;
  unloadReason?: string | null;
  liveRamHeadroomBytes?: number;
}

export interface OnDeviceGeneration {
  qualification: TinyModelQualification;
  replyText: string;
  latencyMs: number;
  firstTokenMs: number;
  tokensPerSecond: number;
  generatedTokens: number;
  peakAppMemoryBytes: number;
  servedContextTokens: number;
}

export interface OnDeviceModelClient {
  status(): Promise<OnDeviceModelStatus>;
  install(): Promise<OnDeviceModelStatus>;
  remove(): Promise<OnDeviceModelStatus>;
  generate(prompt: string, onDelta?: (text: string) => void): Promise<OnDeviceGeneration>;
  cancel(): Promise<void>;
  unload(): Promise<void>;
  /** True only for a debug simulator build launched with the wiring override. */
  wiringOverride(): Promise<boolean>;
}

type Invoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export function hasNativeOnDeviceModel(): boolean {
  return "__TAURI_INTERNALS__" in globalThis;
}

export function createOnDeviceModelClient(call: Invoker = invoke): OnDeviceModelClient {
  const plugin = <T>(command: string, args?: Record<string, unknown>) => call<T>(`plugin:local-llm|${command}`, args);
  return {
    status: () => plugin("status"),
    install: () => plugin("install"),
    remove: () => plugin("remove"),
    generate: (prompt, onDelta) => {
      const channel = new Channel<string>();
      if (onDelta) channel.onmessage = onDelta;
      return plugin("generate", { prompt, onDelta: channel });
    },
    cancel: () => plugin("cancel"),
    unload: () => plugin("unload"),
    wiringOverride: loadTinyModelWiringOverride,
  };
}

/** "this iPhone" or "this iPad", from the device class the native plugin reports. */
export function onDeviceLabel(status: Pick<OnDeviceModelStatus, "hardwareClass"> | undefined): string {
  return status?.hardwareClass.startsWith("iPad") ? "this iPad" : "this iPhone";
}

/** The routing capability for this phone's model, or undefined when no status is known. */
export function onDeviceCapability(status: OnDeviceModelStatus | undefined, wiringOverride: boolean): TinyModelHostCapability | undefined {
  return evaluateTinyModelHost(status, { deviceLabel: onDeviceLabel(status), acceptWiringTestOnly: wiringOverride });
}

export function qualificationLabel(capability: TinyModelHostCapability | undefined): string {
  if (!capability) return "Checking…";
  if (capability.qualification === "wiring-test-only") return "Wiring test only (simulator, not qualified)";
  if (capability.qualification === "qualified") return "Qualified on this device class";
  return "Not qualified";
}
