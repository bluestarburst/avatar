import { describe, expect, it } from "vitest";
import {
  ASSISTANT_INFERENCE_CHANNEL_ID,
  decodeInferenceWireMessage,
  encodeInferenceStreamFrame,
  encodeInferenceWireMessage,
  inferenceWireMessageSchema,
} from "../src/inference/protocol.js";
import { ASSISTANT_INFERENCE_CHANNEL_DESCRIPTOR } from "../src/inference/channel.js";

describe("assistant.inference.v1", () => {
  it("registers a hosted inference channel descriptor", () => {
    expect(ASSISTANT_INFERENCE_CHANNEL_DESCRIPTOR.id).toBe(ASSISTANT_INFERENCE_CHANNEL_ID);
    expect(ASSISTANT_INFERENCE_CHANNEL_DESCRIPTOR.kind).toBe("inference");
  });

  it("round-trips request and response envelopes", () => {
    const request = inferenceWireMessageSchema.parse({
      version: 1,
      type: "inference.request",
      requestId: "req-1",
      method: "POST",
      path: "/inference/v1/chat/completions",
      body: "{\"model\":\"qwen3.5:0.8b\"}",
    });
    expect(request.type).toBe("inference.request");
    const response = inferenceWireMessageSchema.parse({
      version: 1,
      type: "inference.response",
      requestId: "req-1",
      status: 200,
      body: "{\"choices\":[]}",
    });
    expect(response.type).toBe("inference.response");
  });

  it("encodes u32be stream frames for hosted links", () => {
    const request = inferenceWireMessageSchema.parse({
      version: 1,
      type: "inference.request",
      requestId: "req-2",
      method: "GET",
      path: "/inference/v1/models",
    });
    const frame = encodeInferenceStreamFrame(request);
    expect(frame.byteLength).toBeGreaterThan(4);
    expect(decodeInferenceWireMessage(frame.subarray(4))).toEqual(request);
    expect(decodeInferenceWireMessage(encodeInferenceWireMessage(request))).toEqual(request);
  });
});