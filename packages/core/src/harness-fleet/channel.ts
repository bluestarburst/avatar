import type { ChannelDescriptor } from "openrtc/runtime";
import { ASSISTANT_HARNESS_CHANNEL_ID } from "./protocol.js";
export { ASSISTANT_HARNESS_CHANNEL_ID } from "./protocol.js";

export const ASSISTANT_HARNESS_CHANNEL_SCOPE = "user-device";
export const ASSISTANT_HARNESS_DIAL_TIMEOUT_MS = 30_000;
export const ASSISTANT_HARNESS_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: ASSISTANT_HARNESS_CHANNEL_ID,
  kind: "control",
  ownership: "shared",
  peerModel: "device-first",
  routing: "stream-envelope",
  readiness: "settled-peer",
  promotionPolicy: "eligible",
  signalingPolicy: "hosted",
  description: "Protected OpenRTC Hermes harness management commands, canonical results, and fleet events",
};

export function assistantHarnessChannelConnectOptions(params: {
  deviceId: string;
  ticket: string;
  nativeLabel?: boolean;
  timeoutMs?: number;
}) {
  return {
    deviceId: params.deviceId,
    ticket: params.ticket,
    scope: ASSISTANT_HARNESS_CHANNEL_SCOPE,
    channelId: ASSISTANT_HARNESS_CHANNEL_ID,
    framing: "u32be" as const,
    nativeLabel: params.nativeLabel,
    timeoutMs: params.timeoutMs ?? ASSISTANT_HARNESS_DIAL_TIMEOUT_MS,
  };
}
