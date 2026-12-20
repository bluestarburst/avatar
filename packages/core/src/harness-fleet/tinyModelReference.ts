import type { HermesModelReference } from "./assistantRoles.js";

/** Model references for a controller's single tool-less on-device model. */
export const TINY_MODEL_PROVIDER = "on-device";
export const TINY_MODEL_CONNECTION_ID = "on-device";

export function tinyModelReference(modelId: string): HermesModelReference {
  return { version: 1, provider: TINY_MODEL_PROVIDER, connectionId: TINY_MODEL_CONNECTION_ID, model: modelId };
}

export function isTinyModelReference(reference: HermesModelReference | undefined): boolean {
  return reference?.provider === TINY_MODEL_PROVIDER && reference.connectionId === TINY_MODEL_CONNECTION_ID;
}
