import { describe, expect, it } from "vitest";
import type { ReplicatedTranscript } from "@assistant/core/conversation";
import { readCachedTranscript, writeCachedTranscript } from "../src/transcriptCache.js";
import { WARM_HISTORY_MAX_TURNS, transcriptFromWarmTurns, trimWarmHistoryTurns, warmTurnsFromTranscript } from "../src/warmHistory.js";

function storage() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}

function transcript(count: number, textLength = 10): ReplicatedTranscript {
  return {
    contract: "assistant.replicated-transcript/1", conversationId: "assistant-companion", accountWorkspaceId: "workspace",
    projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0,
    items: Array.from({ length: count }, (_, index) => ({ kind: "message", key: `msg:${index}`,
      message: { messageId: String(index), text: "x".repeat(textLength) } })),
  } as unknown as ReplicatedTranscript;
}

describe("transcript cache", () => {
  it("keeps one account's newest items within the storage budget", () => {
    const store = storage();
    writeCachedTranscript("user-1", { conversationId: "assistant-companion", transcript: transcript(500, 20_000), viewingDeviceId: "phone" }, store);
    const cached = readCachedTranscript("user-1", store)!;
    expect(cached.viewingDeviceId).toBe("phone");
    expect(cached.transcript.items.length).toBeLessThanOrEqual(WARM_HISTORY_MAX_TURNS);
    expect(cached.transcript.items.at(-1)?.key).toBe("msg:499");
    expect(store.values.get("assistant.mobile.transcript.v1:user-1")!.length).toBeLessThanOrEqual(1_500_000);
    expect(readCachedTranscript("user-2", store)).toBeNull();
  });

  it("trims warm history FIFO and rebuilds a display transcript", () => {
    const turns = warmTurnsFromTranscript(transcript(100) as ReplicatedTranscript, WARM_HISTORY_MAX_TURNS);
    expect(turns).toHaveLength(WARM_HISTORY_MAX_TURNS);
    expect(turns[0]?.messageId).toBe(String(100 - WARM_HISTORY_MAX_TURNS));
    expect(trimWarmHistoryTurns([1, 2, 3], 2)).toEqual([2, 3]);
    const rebuilt = transcriptFromWarmTurns("assistant-companion", turns);
    expect(rebuilt.items).toHaveLength(WARM_HISTORY_MAX_TURNS);
    expect(rebuilt.items.at(-1)?.key).toBe(`msg:${turns.at(-1)?.messageId}`);
  });

  it("ignores stored data that is not a transcript", () => {
    const store = storage();
    store.setItem("assistant.mobile.transcript.v1:user-1", "{not json");
    expect(readCachedTranscript("user-1", store)).toBeNull();
    store.setItem("assistant.mobile.transcript.v1:user-1", JSON.stringify({ conversationId: "assistant-companion", transcript: { items: [] } }));
    expect(readCachedTranscript("user-1", store)).toBeNull();
  });
});
