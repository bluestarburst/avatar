import { z } from "zod";
import {
  signedDeviceEnrollmentRequestSchema,
  signedDeviceEnrollmentResultSchema,
} from "./deviceEnrollment.js";
import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  conversationWorkspaceEnvelopeSchema,
  type ConversationWorkspaceEnvelope,
} from "./workspaceProtocol.js";

export type { ConversationWorkspaceEnvelope } from "./workspaceProtocol.js";
export { ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION } from "./workspaceProtocol.js";

export const ASSISTANT_CONVERSATION_CHANNEL_ID = "assistant.conversation.v1";
export const ASSISTANT_CONVERSATION_MAX_FRAME_BYTES = 1024 * 1024;

const id = z.string().trim().min(1).max(128);

export const conversationDeviceEnrollmentRequestSchema = z.object({
  senderDeviceId: id,
  targetDeviceId: id,
  request: signedDeviceEnrollmentRequestSchema,
}).strict();

export const conversationDeviceEnrollmentResultSchema = z.object({
  senderDeviceId: id,
  targetDeviceId: id,
  result: signedDeviceEnrollmentResultSchema,
}).strict();

export const conversationWireMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("device_enrollment_request"),
    payload: conversationDeviceEnrollmentRequestSchema,
  }).strict(),
  z.object({
    type: z.literal("device_enrollment_result"),
    payload: conversationDeviceEnrollmentResultSchema,
  }).strict(),
  z.object({
    type: z.literal("workspace"),
    payload: conversationWorkspaceEnvelopeSchema,
  }).strict(),
]);

export type ConversationDeviceEnrollmentRequest = z.infer<
  typeof conversationDeviceEnrollmentRequestSchema
>;
export type ConversationDeviceEnrollmentResult = z.infer<
  typeof conversationDeviceEnrollmentResultSchema
>;
export type ConversationWireMessage =
  | z.infer<typeof conversationWireMessageSchema>
  | { type: "workspace"; payload: ConversationWorkspaceEnvelope };

export function parseConversationWireMessage(value: unknown): ConversationWireMessage {
  return conversationWireMessageSchema.parse(value);
}

export function encodeConversationWireMessage(message: ConversationWireMessage): Uint8Array {
  const validated = conversationWireMessageSchema.parse(message);
  const encoded = new TextEncoder().encode(JSON.stringify(validated));
  if (encoded.byteLength > ASSISTANT_CONVERSATION_MAX_FRAME_BYTES) {
    throw new Error("Assistant conversation frame exceeds the size limit.");
  }
  return encoded;
}

export function decodeConversationWireMessage(payload: Uint8Array): ConversationWireMessage {
  if (payload.byteLength > ASSISTANT_CONVERSATION_MAX_FRAME_BYTES) {
    throw new Error("Assistant conversation frame exceeds the size limit.");
  }
  return parseConversationWireMessage(JSON.parse(new TextDecoder().decode(payload)));
}

export function encodeConversationStreamFrame(message: ConversationWireMessage): Uint8Array {
  const payload = encodeConversationWireMessage(message);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

export function createConversationStreamDecoder(
  onMessage: (message: ConversationWireMessage) => void,
  onError: (error: Error) => void = () => undefined,
): (chunk: Uint8Array) => void {
  let buffer = new Uint8Array(0);
  return (chunk) => {
    const combined = new Uint8Array(buffer.byteLength + chunk.byteLength);
    combined.set(buffer);
    combined.set(chunk, buffer.byteLength);
    buffer = combined;
    while (buffer.byteLength >= 4) {
      const length = new DataView(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength,
      ).getUint32(0, false);
      if (length > ASSISTANT_CONVERSATION_MAX_FRAME_BYTES) {
        buffer = new Uint8Array(0);
        onError(new Error("Assistant conversation frame exceeds the size limit."));
        return;
      }
      if (buffer.byteLength < 4 + length) return;
      const payload = buffer.slice(4, 4 + length);
      buffer = buffer.slice(4 + length);
      try {
        onMessage(decodeConversationWireMessage(payload));
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  };
}
