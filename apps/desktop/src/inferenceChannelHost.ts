import { invoke } from "@tauri-apps/api/core";
import {
  inferenceWireMessageSchema,
  type InferenceWireMessage,
  type InferenceWireRequest,
} from "@assistant/core/browser";

/** Answer enrolled `assistant.inference.v1` requests via the native inference proxy. */
export async function handleInferenceChannelMessage(raw: unknown, senderDeviceId: string): Promise<InferenceWireMessage | null> {
  const parsed = inferenceWireMessageSchema.safeParse(raw);
  if (!parsed.success || parsed.data.type !== "inference.request") return null;
  return respond(parsed.data, senderDeviceId);
}

async function respond(request: InferenceWireRequest, senderDeviceId: string): Promise<InferenceWireMessage> {
  const proxy = await invoke<{ status: number; headers?: Record<string, string>; body: string }>(
    "assistant_desktop_inference_proxy",
    {
      senderDeviceId,
      request: {
        method: request.method,
        path: request.path,
        body: request.body,
        background: request.headers?.["x-avatar-work"] === "background",
      },
    },
  );
  return inferenceWireMessageSchema.parse({
    version: 1,
    type: "inference.response",
    requestId: request.requestId,
    status: proxy.status,
    headers: proxy.headers,
    body: proxy.body,
  });
}