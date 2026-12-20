import { describe, expect, it, vi } from "vitest";
import {
  InMemoryConversationWorkspaceClientStore,
  canonicalConversationMessageSchema,
  conversationBusy,
  conversationRunSummarySchema,
  conversationSummarySchema,
  type ConversationWorkspacePayload,
  type LogConversation,
} from "../src/conversation.js";

const at = "2026-12-05T12:00:00.000Z";
type Delta = Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>;

function thread(conversationId: string, runState: string | null, replyStatus: "final" | null, partStatus = "final"): LogConversation {
  const runs = runState ? [conversationRunSummarySchema.parse({
    runId: "run-1", conversationId, userMessageId: "ask", assistantMessageId: "reply", requestedByDeviceId: "mac",
    harnessKind: "hermes", state: runState, startedAt: at, finishedAt: runState === "complete" ? at : null,
    errorCode: null, errorMessage: null,
  })] : [];
  const message = (messageId: string, role: "user" | "assistant", ordinal: string, status: string, parts: unknown[]) =>
    canonicalConversationMessageSchema.parse({
      messageId, conversationId, messageOrdinal: ordinal, role, authorDeviceId: null, commandId: null, runId: "run-1",
      status, text: "Done", finishReason: null, createdAt: at, finalizedAt: at, parts,
    });
  const messages = runState ? [message("ask", "user", "1", "final", [])] : [];
  if (replyStatus) {
    messages.push(message("reply", "assistant", "2", replyStatus, [
      { kind: "text", partId: "p0", messageId: "reply", ordinal: 0, status: partStatus, text: "Done" },
    ]));
  }
  return {
    conversation: conversationSummarySchema.parse({
      conversationId, hostDeviceId: "pc", hostEpoch: "epoch", title: "Chat", titleSource: "generated",
      visibility: "all_paired_devices", revision: "1", headCursor: "0", latestMessageOrdinal: null, latestMessageId: null,
      latestPreview: null, latestRunState: runs.at(-1)?.state ?? "idle", createdByDeviceId: "pc", createdAt: at, updatedAt: at, archivedAt: null,
    }),
    messages, runs,
  };
}

function delta(conversationId: string, sequence: number, text: string, runId = "run-1", messageId = "reply"): Delta {
  return { kind: "stream_delta", conversationId, runId, messageId, streamSequence: sequence, deltaKind: "text", text, part: null, emittedAt: at };
}

const busy = (store: InMemoryConversationWorkspaceClientStore, conversationId: string) =>
  conversationBusy(store.snapshot().projections[conversationId]!);

describe("what makes a conversation busy", () => {
  it("follows the live reply of a peer while it arrives and clears when the run completes", () => {
    const store = new InMemoryConversationWorkspaceClientStore();
    store.setConversations([thread("chat", "queued", null)]);
    expect(busy(store, "chat")).toBe(true);

    // The executor's replies reach this peer before its run state does.
    store.applyStreamDelta(delta("chat", 0, "Hel"));
    store.applyStreamDelta(delta("chat", 1, "lo"));
    expect(store.snapshot().projections.chat!.streaming[0]?.text).toBe("Hello");
    expect(busy(store, "chat")).toBe(true);

    store.setConversations([thread("chat", "complete", "final")]);
    expect(store.snapshot().projections.chat!.streaming).toEqual([]);
    expect(busy(store, "chat")).toBe(false);

    // A delta that arrives after the run is over is not a reply being written.
    store.applyStreamDelta(delta("chat", 2, "!"));
    expect(store.snapshot().projections.chat!.streaming).toEqual([]);
    expect(busy(store, "chat")).toBe(false);
  });

  it("is not busy for a final reply whose part was left streaming, in a main or a task thread", () => {
    for (const id of ["agent", "agent:task:one"]) {
      const store = new InMemoryConversationWorkspaceClientStore();
      store.setConversations([thread(id, "complete", "final", "streaming")]);
      expect(busy(store, id)).toBe(false);
    }
  });

  it("drops a reply stream that nothing in the log accounts for once no run is open", () => {
    const store = new InMemoryConversationWorkspaceClientStore();
    store.setConversations([thread("chat", "complete", "final")]);
    store.applyStreamDelta(delta("chat", 0, "orphan", "other-run", "orphan-reply"));
    expect(busy(store, "chat")).toBe(true);
    store.setConversations([thread("chat", "complete", "final"), thread("other", null, null)]);
    expect(busy(store, "chat")).toBe(false);
  });

  it("stops counting a reply the log never shows running once its deltas fall silent", () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryConversationWorkspaceClientStore();
      store.setConversations([thread("chat", "complete", "final")]);
      store.applyStreamDelta(delta("chat", 0, "", "ghost-run", "ghost-reply"));
      expect(busy(store, "chat")).toBe(true);
      vi.advanceTimersByTime(20_000);
      store.applyStreamDelta(delta("chat", 1, "still here", "ghost-run", "ghost-reply"));
      vi.advanceTimersByTime(20_000);
      expect(busy(store, "chat")).toBe(true);
      vi.advanceTimersByTime(11_000);
      expect(busy(store, "chat")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a reply whose run the log shows open, however quiet it is", () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryConversationWorkspaceClientStore();
      store.setConversations([thread("chat", "running", null)]);
      store.applyStreamDelta(delta("chat", 0, "thinking"));
      vi.advanceTimersByTime(120_000);
      expect(busy(store, "chat")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the replies of a run its executor reports over", () => {
    const store = new InMemoryConversationWorkspaceClientStore();
    store.setConversations([thread("chat", "complete", "final")]);
    store.applyStreamDelta(delta("chat", 0, "partial", "ghost-run", "ghost-reply"));
    expect(busy(store, "chat")).toBe(true);
    store.endRunStreams("ghost-run");
    expect(busy(store, "chat")).toBe(false);
  });
});
