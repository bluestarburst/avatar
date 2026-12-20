import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_CONVERSATION_MAX_FRAME_BYTES,
  createConversationStreamDecoder,
  decodeConversationWireMessage,
  encodeConversationStreamFrame,
  encodeConversationWireMessage,
  parseConversationWireMessage,
} from "../src/conversation/protocol.js";
import {
  createDeviceEnrollmentRequest,
  createDeviceEnrollmentResult,
} from "../src/conversation/deviceEnrollment.js";
import { createDeviceSigningIdentity } from "../src/conversation/deviceIdentity.js";
import { ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION } from "../src/conversation/workspaceProtocol.js";

const now = new Date("2026-08-08T12:00:00.000Z");

describe("Assistant conversation channel framing", () => {
  it("round-trips canonical signed device enrollment", async () => {
    const host = await createDeviceSigningIdentity("desktop-1");
    const result = await createDeviceEnrollmentResult(host, {
      requestId: "request-1",
      targetDeviceId: "mobile-1",
      accepted: true,
      message: "Signed-in device connected.",
      enrollmentEpoch: "enrollment-1",
      hostEpoch: "host-1",
      workspaceProtocolVersions: [ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION],
      now,
    });
    const message = {
      type: "device_enrollment_result" as const,
      payload: {
        senderDeviceId: host.deviceId,
        targetDeviceId: "mobile-1",
        result,
      },
    };
    expect(decodeConversationWireMessage(encodeConversationWireMessage(message))).toEqual(message);
  });

  it("rejects retired pairing frames, unknown fields, and oversized frames", () => {
    for (const type of ["pairing_request", "pairing_result", "command", "event", "ack"]) {
      expect(() => parseConversationWireMessage({ type, payload: {} })).toThrow();
    }
    expect(() => parseConversationWireMessage({
      type: "device_enrollment_request",
      payload: {
        senderDeviceId: "mobile-1",
        targetDeviceId: "desktop-1",
        request: { payload: "value", signature: "value" },
        unexpected: true,
      },
    })).toThrow();
    expect(() => decodeConversationWireMessage(
      new Uint8Array(ASSISTANT_CONVERSATION_MAX_FRAME_BYTES + 1),
    )).toThrow("size limit");
  });

  it("reassembles partial frames and processes adjacent enrollment frames", async () => {
    const firstIdentity = await createDeviceSigningIdentity("mobile-1");
    const secondIdentity = await createDeviceSigningIdentity("mobile-2");
    const first = encodeConversationStreamFrame({
      type: "device_enrollment_request",
      payload: {
        senderDeviceId: firstIdentity.deviceId,
        targetDeviceId: "desktop-1",
        request: await createDeviceEnrollmentRequest(firstIdentity, "desktop-1", {
          requestId: "request-1",
          now,
        }),
      },
    });
    const second = encodeConversationStreamFrame({
      type: "device_enrollment_request",
      payload: {
        senderDeviceId: secondIdentity.deviceId,
        targetDeviceId: "desktop-1",
        request: await createDeviceEnrollmentRequest(secondIdentity, "desktop-1", {
          requestId: "request-2",
          now,
        }),
      },
    });
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decode = createConversationStreamDecoder(
      (message) => messages.push(message),
      (error) => errors.push(error),
    );
    decode(first.slice(0, 3));
    expect(messages).toHaveLength(0);
    const remainder = new Uint8Array(first.byteLength - 3 + second.byteLength);
    remainder.set(first.slice(3));
    remainder.set(second, first.byteLength - 3);
    decode(remainder);
    expect(errors).toHaveLength(0);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      type: "device_enrollment_request",
      payload: { senderDeviceId: "mobile-2" },
    });
  });

  it("fails a declared oversized stream frame before buffering its payload", () => {
    const onMessage = vi.fn();
    const onError = vi.fn();
    const decode = createConversationStreamDecoder(onMessage, onError);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(
      0,
      ASSISTANT_CONVERSATION_MAX_FRAME_BYTES + 1,
      false,
    );
    decode(header);
    expect(onMessage).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      message: "Assistant conversation frame exceeds the size limit.",
    });
  });
});
