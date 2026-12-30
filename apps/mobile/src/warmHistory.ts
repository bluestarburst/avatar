import {
  transcriptMessages,
  type ReplicatedMessageView,
  type ReplicatedTranscript,
} from "@assistant/core/conversation";

/** Latest settled turns kept for the browser controller warm history. */
export const WARM_HISTORY_MAX_TURNS = 40;

export interface WarmHistoryTurn {
  messageId: string;
  nodeId: string;
  role: "user" | "assistant" | "system";
  text: string;
  status: ReplicatedMessageView["status"];
  createdAt: string;
  displayOrdinal: number;
  runId: string | null;
  authorDeviceId: string | null;
  authorDeviceName: string | null;
  executorDeviceId: string | null;
  executorDeviceName: string | null;
}

/** Keep only the newest turns (FIFO eviction from the front). */
export function trimWarmHistoryTurns<T>(turns: readonly T[], max = WARM_HISTORY_MAX_TURNS): T[] {
  const limit = Math.max(1, Math.min(80, Math.floor(max)));
  return turns.length <= limit ? [...turns] : turns.slice(-limit);
}

/** Flatten a replica transcript into the simple warm-history turn list. */
export function warmTurnsFromTranscript(
  transcript: ReplicatedTranscript | null | undefined,
  max = WARM_HISTORY_MAX_TURNS,
): WarmHistoryTurn[] {
  if (!transcript) return [];
  return trimWarmHistoryTurns(
    transcriptMessages(transcript.items).map((message) => ({
      messageId: message.messageId,
      nodeId: message.nodeId,
      role: message.role,
      text: message.text,
      status: message.status,
      createdAt: message.createdAt,
      displayOrdinal: message.displayOrdinal,
      runId: message.runId,
      authorDeviceId: message.authorDeviceId,
      authorDeviceName: message.authorDeviceName,
      executorDeviceId: message.executorDeviceId,
      executorDeviceName: message.executorDeviceName,
    })),
    max,
  );
}

/** Build a display transcript the chat UI already understands. */
export function transcriptFromWarmTurns(
  conversationId: string,
  turns: readonly WarmHistoryTurn[],
  /** Runs known to be still working; the warm feed does not carry run states. */
  openRunIds: ReadonlySet<string> = new Set(),
): ReplicatedTranscript {
  const items = trimWarmHistoryTurns(turns).map((turn, index) => ({
    kind: "message" as const,
    key: `msg:${turn.messageId}`,
    message: {
      messageId: turn.messageId,
      nodeId: turn.nodeId || turn.messageId,
      role: turn.role,
      authorDeviceId: turn.authorDeviceId,
      authorDeviceName: turn.authorDeviceName,
      executorDeviceId: turn.executorDeviceId,
      executorDeviceName: turn.executorDeviceName,
      runId: turn.runId,
      runState: turn.runId && openRunIds.has(turn.runId) ? "running" as const : null,
      status: turn.status,
      text: turn.text,
      parts: [],
      finishReason: turn.status === "final" ? "stop" as const : null,
      createdAt: turn.createdAt,
      displayOrdinal: turn.displayOrdinal || index + 1,
      admission: null,
    },
  }));
  return {
    contract: "assistant.replicated-transcript/1",
    conversationId,
    accountWorkspaceId: "warm-history",
    projectionDigest: "0".repeat(64),
    completeness: "complete",
    pendingParentCount: 0,
    items,
  };
}
