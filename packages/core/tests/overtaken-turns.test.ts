import { describe, expect, it } from "vitest";
import { conversationBusy } from "../src/conversation/workspaceClient.js";
import { logConversation } from "../src/conversation/replicated/logWorkspace.js";
import { transcriptMessages, withLiveReplies } from "../src/conversation/replicated/liveTranscript.js";
import type { ReplicatedTranscript, TranscriptItem } from "../src/conversation/replicatedHistoryContract.js";

type RunState = "queued" | "running" | "complete";

function turn(id: string, runState: RunState, executor = "mac-old"): TranscriptItem {
  return { kind: "message", key: `msg:${id}`, message: {
    messageId: id, nodeId: id, role: "user", authorDeviceId: executor, authorDeviceName: executor,
    executorDeviceId: executor, executorDeviceName: executor, runId: `run-${id}`, runState, runErrorCode: null,
    status: "final", text: id, parts: [{ kind: "text", partId: "p0", text: id }], finishReason: null,
    createdAt: new Date(1000).toISOString(), displayOrdinal: 1, admission: "offline" } } as TranscriptItem;
}

function split(branches: TranscriptItem[][], rejoined: boolean): TranscriptItem {
  return { kind: "divergence", key: "div:fork", divergence: {
    divergenceId: "fork", forkNodeId: "fork", afterMessageId: null, rejoinNodeId: rejoined ? "rejoin" : null,
    state: rejoined ? "rejoined" : "open", crossLinked: false,
    notice: { kind: "history_diverged", branchCount: branches.length, deviceNames: [], firstDivergedAt: "", lastDivergedAt: "" },
    branches: branches.map((items, index) => ({ branchId: `b${index}`, label: `b${index}`, deviceIds: [], deviceNames: [],
      range: { firstMessageId: "", lastMessageId: "" }, items })) } } as unknown as TranscriptItem;
}

function busy(items: TranscriptItem[]): boolean {
  const transcript = { contract: "assistant.replicated-transcript/1", conversationId: "chat", accountWorkspaceId: "test",
    projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0, items } as ReplicatedTranscript;
  return conversationBusy({ runs: logConversation("chat", transcript, { hostDeviceId: "pc", hostEpoch: "epoch" }).runs, streaming: [] });
}

describe("queued turns the chat moved past", () => {
  it("stop reading as running once a later turn on their line was taken up", () => {
    // A replaced device's turn, left queued inside a split that later rejoined.
    const items = [split([[turn("pc-1", "complete", "pc")], [turn("mac-1", "queued")]], true), turn("pc-2", "complete", "pc")];
    expect(busy(items)).toBe(false);
    const shown = transcriptMessages(withLiveReplies(items, [])).find(message => message.messageId === "mac-1");
    expect(shown?.runState).toBe("not_run_diverged");
  });

  it("still count while nothing after them has run, or once their executor starts them", () => {
    expect(busy([turn("pc-1", "complete", "pc"), turn("mac-1", "queued")])).toBe(true);
    // A sibling branch is not a descendant: its progress does not overtake this one.
    expect(busy([split([[turn("pc-1", "complete", "pc")], [turn("mac-1", "queued")]], false)])).toBe(true);
    expect(busy([turn("mac-1", "running"), turn("pc-2", "queued", "pc")])).toBe(true);
  });
});
