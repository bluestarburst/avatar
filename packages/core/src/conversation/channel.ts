import type { ChannelDescriptor } from "openrtc/runtime";
import { ASSISTANT_CONVERSATION_CHANNEL_ID } from "./protocol.js";
export { ASSISTANT_CONVERSATION_CHANNEL_ID } from "./protocol.js";

// Conversation traffic rides the protected managed user-device session.
// Durability belongs to Assistant's repository/outbox, not to a parallel
// OpenRTC lifecycle scope.
export const ASSISTANT_CONVERSATION_CHANNEL_SCOPE = "user-device";
export const ASSISTANT_CONVERSATION_DIAL_TIMEOUT_MS = 30_000;

export const ASSISTANT_CONVERSATION_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: ASSISTANT_CONVERSATION_CHANNEL_ID,
  kind: "conversation",
  ownership: "shared",
  peerModel: "device-first",
  routing: "stream-envelope",
  readiness: "settled-peer",
  promotionPolicy: "eligible",
  signalingPolicy: "hosted",
  description: "Protected Avatar conversation commands, events, history, and human decisions",
};

export function assistantConversationChannelConnectOptions(params: {
  deviceId: string;
  ticket: string;
  nativeLabel?: boolean;
  timeoutMs?: number;
}) {
  return {
    deviceId: params.deviceId,
    ticket: params.ticket,
    scope: ASSISTANT_CONVERSATION_CHANNEL_SCOPE,
    channelId: ASSISTANT_CONVERSATION_CHANNEL_ID,
    framing: "u32be" as const,
    nativeLabel: params.nativeLabel,
    timeoutMs: params.timeoutMs ?? ASSISTANT_CONVERSATION_DIAL_TIMEOUT_MS,
  };
}
