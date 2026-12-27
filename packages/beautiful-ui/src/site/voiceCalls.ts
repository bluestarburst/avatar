import type { DivergenceMessageView, TranscriptItem } from "./DivergenceTranscript.js";

/*
 * A voice call is part of the conversation it was made in, and its messages are
 * told apart by id: `call:<callId>:…` for what was said and the answers to it,
 * `call-end:<callId>` for the row written when the call ends. The conversation
 * shows one marker in their place, which opens the call's own messages.
 */

/** A new id for something said in a call: its turn, or the run that answers it. */
export const voiceCallMessageId = (callId: string) => `call:${callId}:${globalThis.crypto.randomUUID()}`;

export const voiceCallEndId = (callId: string) => `call-end:${callId}`;

/** The call a message belongs to. An answer's id starts with its run's. */
export function voiceCallOf(messageId: string | undefined): { callId: string; end: boolean } | undefined {
  const match = /^call(-end)?:([^:]+)/.exec(messageId ?? "");
  return match ? { callId: match[2]!, end: Boolean(match[1]) } : undefined;
}

/** "Voice call lasted 1h 4m", "3m 12s" or "9s". */
export function voiceCallEndText(durationMs: number): string {
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  const [hours, minutes, rest] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return `Voice call lasted ${hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${rest}s` : `${rest}s`}`;
}

/** Puts one marker where each call began, in place of its messages. A call with no messages left has none. */
export function withVoiceCalls<M extends DivergenceMessageView & { role: string; text: string }>(items: readonly TranscriptItem<M>[]): TranscriptItem<M>[] {
  const ends = new Map<string, M>();
  for (const item of items) {
    const call = item.kind === "message" ? voiceCallOf(item.message.messageId) : undefined;
    if (item.kind === "message" && call?.end) ends.set(call.callId, item.message);
  }
  const marked = new Set<string>();
  return items.flatMap((item): TranscriptItem<M>[] => {
    if (item.kind === "divergence") return [{ ...item, divergence: { ...item.divergence, branches: item.divergence.branches.map(
      (branch) => ({ ...branch, items: withVoiceCalls(branch.items) })) } }];
    const call = voiceCallOf(item.message.messageId);
    if (!call) return [item];
    if (call.end || marked.has(call.callId)) return [];
    marked.add(call.callId);
    const messageId = voiceCallEndId(call.callId);
    // Still running, or cut off before its end was written: there is no length to give.
    const message = ends.get(call.callId)
      ?? { ...item.message, messageId, role: "system", text: "Voice call", parts: [], status: "final", runId: null, runState: null };
    return [{ kind: "message", key: `msg:${messageId}`, message }];
  });
}

/** What was said in one call, from every version of the conversation. */
export function voiceCallItems<M extends DivergenceMessageView>(items: readonly TranscriptItem<M>[], callId: string): TranscriptItem<M>[] {
  return items.flatMap((item) => {
    if (item.kind === "divergence") return item.divergence.branches.flatMap((branch) => voiceCallItems(branch.items, callId));
    const call = voiceCallOf(item.message.messageId);
    return call?.callId === callId && !call.end ? [item] : [];
  });
}
