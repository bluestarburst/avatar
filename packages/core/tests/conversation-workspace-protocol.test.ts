import { describe, expect, it } from "vitest";
import {
  ASSISTANT_CONVERSATION_MAX_PAGE_SIZE,
  ASSISTANT_CONVERSATION_PROJECTION_SNAPSHOT_SCHEMA_VERSION,
  ASSISTANT_CONVERSATION_SNAPSHOT_MAX_PAGE_BYTES,
  ASSISTANT_CONVERSATION_SNAPSHOT_MAX_PAGES,
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  canonicalConversationWorkspaceSigningPayload,
  canonicalJson,
  canonicalConversationPartSchema,
  compareConversationCursor,
  conversationWorkspaceEnvelopeSchema,
  conversationWorkspacePayloadDigest,
  conversationWorkspacePayloadSchema,
  signConversationWorkspaceEnvelope,
  verifyConversationWorkspaceEnvelope,
  type ConversationWorkspaceEnvelope,
  type ConversationWorkspacePayload,
} from "../src/conversation/workspaceProtocol.js";
import { createPairingIdentity } from "../src/conversation/deviceIdentity.js";
import {
  decodeConversationWireMessage,
  encodeConversationWireMessage,
} from "../src/conversation/protocol.js";

const now = "2026-07-26T12:00:00.000Z";

function createPayload(
  overrides: Partial<Extract<ConversationWorkspacePayload, { kind: "cancel_run" }>> = {},
): Extract<ConversationWorkspacePayload, { kind: "cancel_run" }> {
  return conversationWorkspacePayloadSchema.parse({
    kind: "cancel_run",
    commandId: "command-1",
    conversationId: "conversation-1",
    runId: "run-1",
    reason: "Stop from the phone",
    ...overrides,
  }) as Extract<ConversationWorkspacePayload, { kind: "cancel_run" }>;
}

async function createEnvelope(
  payload: ConversationWorkspacePayload = createPayload(),
): Promise<ConversationWorkspaceEnvelope> {
  return conversationWorkspaceEnvelopeSchema.parse({
    protocolVersion: ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
    envelopeId: "envelope-1",
    senderDeviceId: "mobile-1",
    targetDeviceId: "desktop-1",
    pairingEpoch: "pairing-epoch-1",
    hostEpoch: "host-epoch-1",
    issuedAt: now,
    payloadDigest: await conversationWorkspacePayloadDigest(payload),
    signature: "A".repeat(86),
    payload,
  });
}

describe("Assistant conversation workspace protocol", () => {
  it("carries bounded saved-image references instead of binary data in tool parts", () => {
    const image = { assetId: "a".repeat(64), mimeType: "image/png", byteLength: 8 };
    const part = { kind: "tool", partId: "capture-part", messageId: "assistant-message", ordinal: 0,
      status: "final", toolCallId: "capture-call", toolId: "computer_use", title: "Capture screen",
      toolStatus: "succeeded", summary: null, providerId: null, fabricAuditId: null, resultImages: [image] };
    expect(canonicalConversationPartSchema.parse(part)).toEqual(part);
    for (const resultImages of [
      [{ ...image, assetId: "../private" }],
      [{ ...image, byteLength: 8 * 1024 * 1024 + 1 }],
      [{ ...image, mimeType: "image/svg+xml" }],
      [{ ...image, dataUrl: "data:image/png;base64,private" }],
      Array.from({ length: 17 }, () => image),
    ]) expect(() => canonicalConversationPartSchema.parse({ ...part, resultImages })).toThrow();
  });

  it("round-trips a signed workspace delivery envelope", async () => {
    const envelope = await createEnvelope();
    const encoded = encodeConversationWireMessage({
      type: "workspace",
      payload: envelope,
    });
    expect(decodeConversationWireMessage(encoded)).toEqual({
      type: "workspace",
      payload: envelope,
    });
  });

  it("rejects unknown versions, unknown fields, and invalid identities", async () => {
    const envelope = await createEnvelope();
    expect(() => conversationWorkspaceEnvelopeSchema.parse({
      ...envelope,
      protocolVersion: "1.2",
    })).toThrow();
    expect(() => conversationWorkspaceEnvelopeSchema.parse({
      ...envelope,
      unexpected: true,
    })).toThrow();
    expect(() => conversationWorkspaceEnvelopeSchema.parse({
      ...envelope,
      senderDeviceId: "",
    })).toThrow();
  });

  it("uses canonical payload digests independent of object insertion order", async () => {
    const left = createPayload();
    const right = {
      reason: left.reason,
      runId: left.runId,
      conversationId: left.conversationId,
      commandId: left.commandId,
      kind: left.kind,
    } satisfies ConversationWorkspacePayload;
    expect(canonicalJson(left)).toBe(canonicalJson(right));
    expect(await conversationWorkspacePayloadDigest(left))
      .toBe(await conversationWorkspacePayloadDigest(right));
  });

  it("omits undefined optional keys from canonicalJson so signed envelopes survive JSON transport", async () => {
    const identity = await createPairingIdentity("device-host-1");
    const envelope = await signConversationWorkspaceEnvelope(identity, {
      targetDeviceId: "device-phone-1",
      pairingEpoch: "pairing-1",
      hostEpoch: "host-epoch-1",
      issuedAt: new Date("2026-12-15T04:00:00.000Z"),
      payload: {
        kind: "voice_call_state",
        requestId: "req-stop-1",
        callId: "2a3ee640-74f4-4ac8-8e6d-ba9161d12bca",
        state: {
          active: false,
          pending: false,
          status: "Voice is off",
          muted: undefined,
          speaker: undefined,
          startedAt: undefined,
        },
      },
    });
    const wire = JSON.parse(JSON.stringify(envelope)) as unknown;
    const verified = await verifyConversationWorkspaceEnvelope(wire, identity.publicKey, {
      expectedSenderDeviceId: identity.deviceId,
      expectedTargetDeviceId: "device-phone-1",
      expectedPairingEpoch: "pairing-1",
      expectedHostEpoch: "host-epoch-1",
      now: new Date("2026-12-15T04:00:01.000Z"),
    });
    expect(verified.payload.kind).toBe("voice_call_state");
  });

  it("bounds ephemeral live call partial text and requires a call UUID", () => {
    const callId = "2a3ee640-74f4-4ac8-8e6d-ba9161d12bca";
    expect(conversationWorkspacePayloadSchema.parse({ kind: "voice_call_partial", callId, text: "hello" }))
      .toEqual({ kind: "voice_call_partial", callId, text: "hello" });
    expect(() => conversationWorkspacePayloadSchema.parse({ kind: "voice_call_partial", callId, text: "x".repeat(8001) })).toThrow();
    expect(() => conversationWorkspacePayloadSchema.parse({ kind: "voice_call_partial", callId: "bad", text: "hello" })).toThrow();
  });

  it("compares opaque 64-bit cursors without JavaScript number coercion", () => {
    expect(compareConversationCursor("9", "10")).toBeLessThan(0);
    expect(compareConversationCursor("9007199254740992", "9007199254740993")).toBeLessThan(0);
    expect(compareConversationCursor("18446744073709551615", "18446744073709551615")).toBe(0);
    expect(() => compareConversationCursor("01", "1")).toThrow();
    expect(() => compareConversationCursor("-1", "1")).toThrow();
  });

  it("bounds synchronization pages", () => {
    expect(() => conversationWorkspacePayloadSchema.parse({
      kind: "sync_changes",
      requestId: "request-1",
      afterCursor: "0",
      limit: ASSISTANT_CONVERSATION_MAX_PAGE_SIZE + 1,
    })).toThrow();
  });

  it("permits only bounded read-only memory requests on the protected client channel", () => {
    expect(conversationWorkspacePayloadSchema.parse({
      kind: "request_memory",
      requestId: "memory-search",
      conversationId: "assistant-timeline",
      request: {
        kind: "search",
        query: "preferred editor",
        limit: 20,
      },
    })).toMatchObject({
      kind: "request_memory",
      request: { kind: "search" },
    });
    expect(() => conversationWorkspacePayloadSchema.parse({
      kind: "request_memory",
      requestId: "memory-mutation",
      conversationId: "assistant-timeline",
      request: {
        kind: "forget",
        memoryId: "memory-1",
      },
    })).toThrow();
    expect(() => conversationWorkspacePayloadSchema.parse({
      kind: "request_memory",
      requestId: "memory-oversized",
      conversationId: "assistant-timeline",
      request: {
        kind: "search",
        query: "x".repeat(513),
        limit: 20,
      },
    })).toThrow();
  });

  it("binds signing material to sender, target, epochs, digest, and payload", async () => {
    const envelope = await createEnvelope();
    const { signature: _, ...unsigned } = envelope;
    const signingPayload = canonicalConversationWorkspaceSigningPayload(unsigned);
    expect(signingPayload).toContain('"senderDeviceId":"mobile-1"');
    expect(signingPayload).toContain('"targetDeviceId":"desktop-1"');
    expect(signingPayload).toContain('"pairingEpoch":"pairing-epoch-1"');
    expect(signingPayload).toContain('"hostEpoch":"host-epoch-1"');
    expect(signingPayload).toContain(`"payloadDigest":"${envelope.payloadDigest}"`);
    expect(signingPayload).toContain('"conversationId":"conversation-1"');
  });

  it("signs durable envelopes and rejects tampering, wrong identity, and stale epochs", async () => {
    const client = await createPairingIdentity("mobile-1");
    const envelope = await signConversationWorkspaceEnvelope(client, {
      targetDeviceId: "desktop-1",
      pairingEpoch: "pairing-epoch-1",
      hostEpoch: "host-epoch-1",
      payload: createPayload(),
      envelopeId: "envelope-signed",
      issuedAt: new Date(now),
    });
    await expect(verifyConversationWorkspaceEnvelope(envelope, client.publicKey, {
      expectedSenderDeviceId: "mobile-1",
      expectedTargetDeviceId: "desktop-1",
      expectedPairingEpoch: "pairing-epoch-1",
      expectedHostEpoch: "host-epoch-1",
      now: new Date(now),
    })).resolves.toEqual(envelope);
    await expect(verifyConversationWorkspaceEnvelope(envelope, client.publicKey, {
      expectedSenderDeviceId: "other-mobile",
      now: new Date(now),
    })).rejects.toThrow("admitted device");
    await expect(verifyConversationWorkspaceEnvelope(envelope, client.publicKey, {
      expectedPairingEpoch: "pairing-epoch-2",
      now: new Date(now),
    })).rejects.toThrow("pairing epoch");
    await expect(verifyConversationWorkspaceEnvelope({
      ...envelope,
      payload: createPayload({ reason: "tampered" }),
    }, client.publicKey, {
      now: new Date(now),
    })).rejects.toThrow("digest");
  });
});
