import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_CONVERSATION_PROJECTION_SNAPSHOT_SCHEMA_VERSION,
  ConversationWorkspaceController,
  canonicalConversationMessageSchema,
  conversationSummarySchema,
  conversationWorkspaceSnapshotPageDigest,
  createPairingIdentity,
  signConversationWorkspaceEnvelope,
  type CanonicalConversationMessage,
  type ConversationSummary,
  type ConversationWorkspaceEnvelope,
  type ConversationWorkspaceDurableProjectionCommit,
  type ConversationWorkspacePayload,
  type ConversationWorkspaceTransport,
} from "../src/conversation.js";

const now = new Date("2026-07-26T12:00:00.000Z");
const pairingEpoch = "pairing-1";
const hostEpoch = "host-1";

class RecordingTransport implements ConversationWorkspaceTransport {
  readonly sent: ConversationWorkspaceEnvelope[] = [];
  error?: Error;
  beforeSend?: (envelope: ConversationWorkspaceEnvelope) => void | Promise<void>;

  async send(envelope: ConversationWorkspaceEnvelope): Promise<void> {
    if (this.error) throw this.error;
    await this.beforeSend?.(envelope);
    this.sent.push(structuredClone(envelope));
  }

  find(kind: ConversationWorkspacePayload["kind"]): ConversationWorkspaceEnvelope {
    const envelope = this.sent.find((candidate) => candidate.payload.kind === kind);
    if (!envelope) throw new Error(`No ${kind} envelope was sent.`);
    return envelope;
  }
}

function summary(
  conversationId: string,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return conversationSummarySchema.parse({
    conversationId,
    hostDeviceId: "desktop-1",
    hostEpoch,
    title: conversationId === "conversation-a" ? "Alpha" : "Beta",
    titleSource: "user",
    visibility: "all_paired_devices",
    revision: "1",
    headCursor: "0",
    latestMessageOrdinal: null,
    latestMessageId: null,
    latestPreview: null,
    latestRunState: "idle",
    createdByDeviceId: "mobile-1",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    archivedAt: null,
    ...overrides,
  });
}

function message(
  conversationId: string,
  messageId: string,
  ordinal: string,
  text: string,
): CanonicalConversationMessage {
  return canonicalConversationMessageSchema.parse({
    messageId,
    conversationId,
    messageOrdinal: ordinal,
    role: "user",
    authorDeviceId: "mobile-1",
    commandId: `command-${messageId}`,
    runId: `run-${messageId}`,
    status: "final",
    text,
    finishReason: null,
    createdAt: now.toISOString(),
    finalizedAt: now.toISOString(),
    parts: [],
  });
}

async function hostEnvelope(
  host: Awaited<ReturnType<typeof createPairingIdentity>>,
  payload: ConversationWorkspacePayload,
): Promise<ConversationWorkspaceEnvelope> {
  return signConversationWorkspaceEnvelope(host, {
    targetDeviceId: "mobile-1",
    pairingEpoch,
    hostEpoch,
    payload,
    issuedAt: now,
  });
}

async function snapshotPage(input: {
  requestId: string;
  snapshotId: string;
  snapshotCursor: string;
  pageIndex: number;
  pageCount: number;
  previousPageDigest: string | null;
  items: Extract<
    ConversationWorkspacePayload,
    { kind: "workspace_snapshot_page" }
  >["items"];
}): Promise<Extract<
  ConversationWorkspacePayload,
  { kind: "workspace_snapshot_page" }
>> {
  const digestInput = {
    projectionSchemaVersion:
      ASSISTANT_CONVERSATION_PROJECTION_SNAPSHOT_SCHEMA_VERSION,
    snapshotId: input.snapshotId,
    snapshotCursor: input.snapshotCursor,
    capturedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    pageIndex: input.pageIndex,
    pageCount: input.pageCount,
    previousPageDigest: input.previousPageDigest,
    items: input.items,
  } as const;
  return {
    kind: "workspace_snapshot_page",
    requestId: input.requestId,
    ...digestInput,
    pageDigest: await conversationWorkspaceSnapshotPageDigest(digestInput),
  };
}

async function setup(persistDurableProjection?: (commit: ConversationWorkspaceDurableProjectionCommit) => void) {
  const host = await createPairingIdentity("desktop-1");
  const client = await createPairingIdentity("mobile-1");
  const transport = new RecordingTransport();
  const controller = new ConversationWorkspaceController({
    identity: client,
    hostDeviceId: host.deviceId,
    hostSigningPublicKey: host.publicKey,
    pairingEpoch,
    hostEpoch,
    transport,
    now: () => now,
    persistDurableProjection,
  });
  return { host, client, transport, controller };
}

describe("ConversationWorkspaceController", () => {

  it("binds saved-image completion to the exact request and cancels even during signing", async () => {
    const { host, transport, controller } = await setup();
    controller.store.setConversations([{ conversation: summary("conversation-a"), messages: [], runs: [] }]);
    const request = { requestId: "image-1", conversationId: "conversation-a", messageId: "message-a",
      toolCallId: "capture-a", image: { assetId: "a".repeat(64), mimeType: "image/png" as const, byteLength: 100 } };
    const cancelled = controller.requestToolResultImage(request);
    const cancelledCheck = expect(cancelled).rejects.toThrow("cancelled");
    controller.cancelPendingResultRequests();
    await cancelledCheck;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(transport.sent).toHaveLength(0);
    await controller.receive(await hostEnvelope(host, { ...request, kind: "tool_result_image_sent" }), host.deviceId);
    expect(controller.getSnapshot().errors).toHaveLength(0);

    const resumedRequest = { ...request, requestId: "image-2" };
    const pending = controller.requestToolResultImage(resumedRequest);
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(transport.find("request_tool_result_image").payload).toMatchObject(resumedRequest);
    await expect(controller.receive(await hostEnvelope(host, {
      ...resumedRequest, kind: "tool_result_image_sent", toolCallId: "wrong-tool",
    }), host.deviceId)).rejects.toThrow("match");
    await controller.receive(await hostEnvelope(host, { ...resumedRequest, kind: "tool_result_image_sent" }), host.deviceId);
    await pending;
    expect(controller.getSnapshot().outbox).toHaveLength(0);
  });

  it("retires bounded image requests on host rejection, timeout and transport failure", async () => {
    const { host, transport, controller } = await setup();
    controller.store.setConversations([{ conversation: summary("conversation-a"), messages: [], runs: [] }]);
    const request = { requestId: "image-1", conversationId: "conversation-a", messageId: "message-a",
      toolCallId: "capture-a", image: { assetId: "a".repeat(64), mimeType: "image/png" as const, byteLength: 100 } };
    const rejected = controller.requestToolResultImage(request);
    const check = expect(rejected).rejects.toThrow("unavailable");
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    await controller.receive(await hostEnvelope(host, { kind: "workspace_error", requestId: request.requestId,
      commandId: null, conversationId: request.conversationId, code: "not_found", message: "Image unavailable.", retryable: false, emittedAt: now.toISOString(),
    }), host.deviceId);
    await check;
    expect(controller.getSnapshot().errors).toHaveLength(0);
    transport.error = new Error("Route unavailable");
    await expect(controller.requestToolResultImage({ ...request, requestId: "image-2" })).rejects.toThrow("Route unavailable");
    transport.error = undefined;
    vi.useFakeTimers();
    try {
      const expired = controller.requestToolResultImage({ ...request, requestId: "image-3" }, 1);
      const expiredCheck = expect(expired).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(1_001);
      await expiredCheck;
      controller.cancelPendingResultRequests();
    } finally { vi.useRealTimers(); }
  });

  it("renews the active conversation subscription after the host route is replaced", async () => {
    const { controller, transport } = await setup();
    controller.store.setConversations([{ conversation: summary("conversation-a"), messages: [], runs: [] }]);
    await controller.selectConversation("conversation-a");
    expect(transport.sent.filter((envelope) => envelope.payload.kind === "subscribe_conversation")).toHaveLength(1);

    await controller.renewActiveConversationSubscription();
    expect(transport.sent.filter((envelope) => envelope.payload.kind === "subscribe_conversation")).toHaveLength(2);
    await controller.selectConversation("conversation-a");
    expect(transport.sent.filter((envelope) => envelope.payload.kind === "subscribe_conversation")).toHaveLength(2);
  });

  it("signs canonical approval decisions into the durable workspace outbox", async () => {
    const { host, transport, controller } = await setup();
    controller.store.setConversations([{ conversation: summary("conversation-a"), messages: [], runs: [] }]);
    // As read from the host's replicated register.
    controller.store.setApprovals([{
      permissionRequestId: "permission-1",
      conversationId: "conversation-a",
      runId: "run-1",
      toolCallId: "tool-1",
      approvalSubjectDigest: "a".repeat(64),
      title: "Allow computer click",
      description: "Allow this exact action once?",
      status: "pending",
      requestedAt: now.toISOString(),
      decidedAt: null,
      decidedByDeviceId: null,
      fabricAuditId: null,
    }]);

    const decided = await controller.decideApproval("permission-1", "allow_once");
    const envelope = transport.find("decide_approval");
    expect(envelope.payload).toMatchObject({
      kind: "decide_approval",
      commandId: decided.commandId,
      conversationId: "conversation-a",
      runId: "run-1",
      permissionRequestId: "permission-1",
      approvalSubjectDigest: "a".repeat(64),
      decision: "allow_once",
    });
    expect(controller.getSnapshot().outbox).toContainEqual(expect.objectContaining({
      commandId: decided.commandId,
      expectedAction: "approval.applied",
      subjectDigest: envelope.payloadDigest,
    }));

    await controller.receive(await hostEnvelope(host, {
      kind: "mutation_ack",
      ackId: "ack-approval-1",
      commandId: decided.commandId,
      conversationId: "conversation-a",
      action: "approval.applied",
      subjectDigest: envelope.payloadDigest,
      acknowledgedAt: now.toISOString(),
    }), host.deviceId);
    expect(controller.getSnapshot().outbox).not.toContainEqual(
      expect.objectContaining({ commandId: decided.commandId }),
    );
  });

});
