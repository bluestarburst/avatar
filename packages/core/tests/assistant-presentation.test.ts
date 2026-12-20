import { describe, expect, it, vi } from "vitest";
import { createAssistantPresentation, projectAssistantActivity, type AssistantPresentationSource } from "../src/presentation.js";
import type { ConversationWorkspaceClientSnapshot } from "../src/conversation/workspaceClient.js";
import { logConversation } from "../src/conversation/replicated/logWorkspace.js";

function empty(): ConversationWorkspaceClientSnapshot {
  return { conversations: [], projections: {}, drafts: {}, outbox: [], appliedCursor: "0", hintedCursor: "0", errors: [] };
}

function source(snapshot = empty()): AssistantPresentationSource {
  return {
    getSnapshot: () => snapshot,
    subscribe: vi.fn(() => vi.fn()),
    selectConversation: vi.fn(async () => undefined),
    sendPrompt: vi.fn(async () => ({ queued: true })),
    decideApproval: vi.fn(async () => undefined),
  };
}

function activeSnapshot(runState: "queued" | null = "queued") {
  const turn = { messageId: "user", nodeId: "user", role: "user" as const, authorDeviceId: "host", authorDeviceName: "Host",
    executorDeviceId: "host", executorDeviceName: "Host", runId: "run", runState, runErrorCode: null,
    status: "final" as const, text: "Hello", parts: [{ kind: "text", partId: "p0", text: "Hello" }], finishReason: null,
    createdAt: new Date(2000).toISOString(), displayOrdinal: 1, admission: "offline" as const };
  const { conversation, messages, runs } = logConversation("chat", { contract: "assistant.replicated-transcript/1", conversationId: "chat",
    accountWorkspaceId: "test", projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0,
    items: [{ kind: "message", key: "msg:user", message: turn }] }, { hostDeviceId: "host", hostEpoch: "epoch" });
  const snapshot = empty();
  snapshot.activeConversationId = "chat";
  snapshot.conversations = [conversation];
  snapshot.projections.chat = { conversation, members: [], messages, runs, approvals: [], streaming: [], historyHasMore: false, historyHighWaterCursor: "1" };
  return snapshot;
}

describe("shared Assistant presentation v1", () => {
  it("delegates to the same controller with receiver binding and preserves errors", async () => {
    const controller = source();
    const view = createAssistantPresentation(controller);
    const first = vi.fn();
    const stop = view.subscribe(first);
    expect(controller.subscribe).toHaveBeenCalledWith(first);
    stop();
    await view.dispatch({ kind: "select_conversation", conversationId: "chat" });
    await view.dispatch({ kind: "submit_prompt", text: "Hello", conversationId: "chat" });
    await view.dispatch({ kind: "decide_approval", permissionRequestId: "approval", decision: "deny_once" });
    expect(controller.selectConversation).toHaveBeenCalledExactlyOnceWith("chat");
    expect(controller.sendPrompt).toHaveBeenCalledExactlyOnceWith("Hello", "chat");
    expect(controller.decideApproval).toHaveBeenCalledExactlyOnceWith("approval", "deny_once");
    expect(vi.mocked(controller.sendPrompt).mock.contexts[0]).toBe(controller);
    const failure = new Error("Revoked device");
    vi.mocked(controller.sendPrompt).mockRejectedValueOnce(failure);
    await expect(view.dispatch({ kind: "submit_prompt", text: "Denied" })).rejects.toBe(failure);
    expect(controller.sendPrompt).toHaveBeenCalledTimes(2);
  });

  it("treats a prompt with no run state as history, not as active work", () => {
    const snapshot = activeSnapshot(null);
    const { conversation, messages, runs } = snapshot.projections.chat!;
    expect(messages.map(message => message.text)).toEqual(["Hello"]);
    expect(runs).toEqual([]);
    expect(conversation.latestRunState).toBe("idle");
    expect(projectAssistantActivity(snapshot).phase).toBe("idle");
  });

  it("keeps readiness unknown without owner evidence and does not infer it from idle activity", () => {
    const view = createAssistantPresentation(source());
    expect(view.getSnapshot().activity.phase).toBe("idle");
    expect(view.getSnapshot().promptReadiness).toEqual({ state: "unknown" });
  });

  it("exposes only controller-supported cancellation and never synthesizes it", async () => {
    const controller = source();
    const view = createAssistantPresentation(controller);
    expect(view.getSnapshot()).toMatchObject({ contractVersion: 1, capabilities: { cancelRun: false } });
    await expect(view.dispatch({ kind: "cancel_run", conversationId: "chat", runId: "run" })).rejects.toThrow("does not support");
    controller.cancelRun = vi.fn(async () => undefined);
    expect(view.getSnapshot().capabilities.cancelRun).toBe(true);
    await view.dispatch({ kind: "cancel_run", conversationId: "chat", runId: "run" });
    expect(controller.cancelRun).toHaveBeenCalledExactlyOnceWith("chat", "run");
  });

  it("derives activity for the active run without stale approvals or tools", () => {
    const snapshot = activeSnapshot();
    const projection = snapshot.projections.chat!;
    expect(projectAssistantActivity(snapshot)).toEqual({ phase: "thinking", conversationId: "chat", runId: "run" });
    projection.streaming.push({ conversationId: "chat", runId: "run", messageId: "assistant", throughSequence: 1, text: "", parts: [{
      kind: "tool", partId: "part", messageId: "assistant", ordinal: 1, status: "streaming", toolCallId: "tool", toolId: "computer", title: "Computer",
      toolStatus: "running", summary: null, providerId: null, fabricAuditId: null,
    }] });
    expect(projectAssistantActivity(snapshot).phase).toBe("working");
    projection.approvals.push({
      permissionRequestId: "approval", conversationId: "chat", runId: "run", toolCallId: "tool", approvalSubjectDigest: "c".repeat(64),
      title: "Approval", description: "Allow?", status: "pending", requestedAt: new Date(3000).toISOString(), decidedAt: null, decidedByDeviceId: null, fabricAuditId: null,
    });
    expect(projectAssistantActivity(snapshot).phase).toBe("approval");
    projection.runs[0]!.state = "complete";
    expect(projectAssistantActivity(snapshot).phase).toBe("idle");
    projection.runs[0]!.state = "interrupted";
    expect(projectAssistantActivity(snapshot).phase).toBe("error");
    snapshot.activeConversationId = "unloaded";
    expect(projectAssistantActivity(snapshot)).toEqual({ phase: "idle", conversationId: "unloaded", runId: null });
  });
});
