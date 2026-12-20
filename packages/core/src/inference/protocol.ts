import { z } from "zod";

export const ASSISTANT_INFERENCE_CHANNEL_ID = "assistant.inference.v1";
export const ASSISTANT_INFERENCE_PROTOCOL_VERSION = 1;
export const ASSISTANT_INFERENCE_MAX_FRAME_BYTES = 256 * 1024;

const shortText = z.string().trim().min(1).max(512);
const headerMap = z.record(z.string().max(128), z.string().max(4096));

export const inferenceWireRequestSchema = z.object({
  version: z.literal(ASSISTANT_INFERENCE_PROTOCOL_VERSION),
  type: z.literal("inference.request"),
  requestId: shortText,
  method: z.enum(["GET", "POST"]),
  path: z.string().max(256).regex(/^\/inference\//),
  headers: headerMap.optional(),
  body: z.string().max(ASSISTANT_INFERENCE_MAX_FRAME_BYTES).optional(),
}).strict();

export const inferenceWireResponseSchema = z.object({
  version: z.literal(ASSISTANT_INFERENCE_PROTOCOL_VERSION),
  type: z.literal("inference.response"),
  requestId: shortText,
  status: z.number().int().min(100).max(599),
  headers: headerMap.optional(),
  body: z.string().max(ASSISTANT_INFERENCE_MAX_FRAME_BYTES),
}).strict();

export const inferenceWireMessageSchema = z.discriminatedUnion("type", [
  inferenceWireRequestSchema,
  inferenceWireResponseSchema,
]);

export type InferenceWireRequest = z.infer<typeof inferenceWireRequestSchema>;
export type InferenceWireResponse = z.infer<typeof inferenceWireResponseSchema>;
export type InferenceWireMessage = z.infer<typeof inferenceWireMessageSchema>;

export function parseInferenceWireMessage(value: unknown): InferenceWireMessage {
  return inferenceWireMessageSchema.parse(value);
}

export function encodeInferenceWireMessage(value: InferenceWireMessage): Uint8Array {
  const encoded = new TextEncoder().encode(JSON.stringify(parseInferenceWireMessage(value)));
  if (encoded.byteLength > ASSISTANT_INFERENCE_MAX_FRAME_BYTES) {
    throw new Error("Assistant inference frame exceeds the size limit.");
  }
  return encoded;
}

export function decodeInferenceWireMessage(value: Uint8Array): InferenceWireMessage {
  if (value.byteLength > ASSISTANT_INFERENCE_MAX_FRAME_BYTES) {
    throw new Error("Assistant inference frame exceeds the size limit.");
  }
  return parseInferenceWireMessage(JSON.parse(new TextDecoder().decode(value)));
}

export function encodeInferenceStreamFrame(value: InferenceWireMessage): Uint8Array {
  const payload = encodeInferenceWireMessage(value);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

export function createInferenceStreamDecoder(
  onMessage: (message: InferenceWireMessage) => void,
  onError: (error: Error) => void = () => undefined,
): (chunk: Uint8Array) => void {
  let buffer = new Uint8Array(0);
  return (chunk) => {
    const combined = new Uint8Array(buffer.byteLength + chunk.byteLength);
    combined.set(buffer);
    combined.set(chunk, buffer.byteLength);
    buffer = combined;
    while (buffer.byteLength >= 4) {
      const length = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, false);
      if (length > ASSISTANT_INFERENCE_MAX_FRAME_BYTES) {
        onError(new Error("Assistant inference frame exceeds the size limit."));
        buffer = new Uint8Array(0);
        return;
      }
      if (buffer.byteLength < 4 + length) return;
      const payload = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      try { onMessage(decodeInferenceWireMessage(payload)); }
      catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
    }
  };
}