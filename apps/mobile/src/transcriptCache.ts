import type { ReplicatedTranscript } from "@assistant/core/conversation";
import { WARM_HISTORY_MAX_TURNS, trimWarmHistoryTurns } from "./warmHistory.js";

/**
 * The Avatar thread as last shown, kept so a launch paints it before the
 * phone's replica opens and before OpenRTC connects. On the browser
 * controller this is also the FIFO warm history: cached turns show first,
 * then a host sync replaces them and trims to the newest N.
 */
export interface CachedTranscript {
  conversationId: string;
  transcript: ReplicatedTranscript;
  viewingDeviceId: string | null;
}

type TranscriptStorage = Pick<Storage, "getItem" | "setItem">;

/** Newest turns kept locally (FIFO). */
const MAX_ITEMS = WARM_HISTORY_MAX_TURNS;
/** Leaves most of the WebView's few-megabyte `localStorage` for everything else. */
const MAX_CHARS = 1_500_000;

const cacheKey = (accountId: string) => `assistant.mobile.transcript.v1:${accountId}`;

function defaultStorage(): TranscriptStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readCachedTranscript(
  accountId: string,
  storage: TranscriptStorage | null = defaultStorage(),
): CachedTranscript | null {
  try {
    const value = JSON.parse(storage?.getItem(cacheKey(accountId)) ?? "null") as CachedTranscript | null;
    if (!value || typeof value.conversationId !== "string"
      || value.transcript?.contract !== "assistant.replicated-transcript/1"
      || value.transcript.conversationId !== value.conversationId
      || !Array.isArray(value.transcript.items)) return null;
    return { ...value, viewingDeviceId: typeof value.viewingDeviceId === "string" ? value.viewingDeviceId : null };
  } catch {
    return null;
  }
}

export function writeCachedTranscript(
  accountId: string,
  value: CachedTranscript,
  storage: TranscriptStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  let items = trimWarmHistoryTurns(value.transcript.items, MAX_ITEMS);
  for (;;) {
    const serialized = JSON.stringify({ ...value, transcript: { ...value.transcript, items } });
    if (serialized.length <= MAX_CHARS || items.length <= 1) {
      try {
        storage.setItem(cacheKey(accountId), serialized);
      } catch {
        // Storage is full; the next launch shows history once the replica opens.
      }
      return;
    }
    items = items.slice(Math.ceil(items.length / 2));
  }
}
