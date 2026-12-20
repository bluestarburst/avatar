import { describe, expect, it } from "vitest";
import { conversationWorkspacePayloadSchema } from "../src/conversation/workspaceProtocol.js";

describe("warm history workspace payloads", () => {
  it("accepts request_recent_history and recent_history", () => {
    expect(conversationWorkspacePayloadSchema.parse({
      kind: "request_recent_history",
      requestId: "r1",
      conversationId: "assistant-companion",
      maxItems: 40,
    }).kind).toBe("request_recent_history");
    expect(conversationWorkspacePayloadSchema.parse({
      kind: "recent_history",
      requestId: "r1",
      conversationId: "assistant-companion",
      messages: [{
        messageId: "m1",
        nodeId: "n1",
        role: "user",
        text: "hi",
        status: "final",
        createdAt: "2026-07-26T12:00:00.000Z",
        displayOrdinal: 1,
        runId: null,
        authorDeviceId: null,
        authorDeviceName: null,
        executorDeviceId: null,
        executorDeviceName: null,
      }],
    }).kind).toBe("recent_history");
  });
});
