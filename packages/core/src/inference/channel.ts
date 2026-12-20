import type { ChannelDescriptor } from "openrtc/runtime";
import { ASSISTANT_INFERENCE_CHANNEL_ID } from "./protocol.js";
export { ASSISTANT_INFERENCE_CHANNEL_ID } from "./protocol.js";

export const ASSISTANT_INFERENCE_CHANNEL_SCOPE = "user-device";
export const ASSISTANT_INFERENCE_DIAL_TIMEOUT_MS = 30_000;

export const ASSISTANT_INFERENCE_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: ASSISTANT_INFERENCE_CHANNEL_ID,
  kind: "inference",
  ownership: "shared",
  peerModel: "device-first",
  routing: "stream-envelope",
  readiness: "settled-peer",
  promotionPolicy: "eligible",
  signalingPolicy: "hosted",
  description: "Opt-in enrolled-device access to a host's shared inference endpoints",
};

export function assistantInferenceChannelConnectOptions(params: {
  deviceId: string;
  ticket: string;
  nativeLabel?: boolean;
  timeoutMs?: number;
}) {
  return {
    deviceId: params.deviceId,
    ticket: params.ticket,
    scope: ASSISTANT_INFERENCE_CHANNEL_SCOPE,
    channelId: ASSISTANT_INFERENCE_CHANNEL_ID,
    framing: "u32be" as const,
    nativeLabel: params.nativeLabel,
    timeoutMs: params.timeoutMs ?? ASSISTANT_INFERENCE_DIAL_TIMEOUT_MS,
  };
}