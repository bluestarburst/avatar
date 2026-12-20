import type { ReplicatedMessageView, TranscriptItem } from "../replicatedHistoryContract.js";
import type { CanonicalConversationPart } from "../workspaceProtocol.js";

/** A reply as it arrives from its executor. It is never stored; the log gets the settled reply. */
export interface LiveReply {
  runId: string;
  messageId: string;
  text: string;
  parts: readonly unknown[];
}

const OPEN_RUN_STATES: ReadonlySet<string> = new Set(["queued", "running", "cancelling"]);

/** Fold adjacent text deltas, leaving the positions of tools and sources intact. */
export function appendTranscriptText(parts: CanonicalConversationPart[], messageId: string, sequence: number, text: string): void {
  const maxTextLength = 16 * 1024;
  for (let offset = 0; offset < text.length;) {
    const last = parts.at(-1);
    // Leave room for a full Unicode character when splitting at the part limit.
    const previous = last?.kind === "text" && last.text.length < maxTextLength - 1 ? last : undefined;
    if (!previous && parts.length >= 512) return;
    let end = Math.min(text.length, offset + maxTextLength - (previous?.text.length ?? 0));
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
    const fragment = text.slice(offset, end);
    if (previous) {
      parts[parts.length - 1] = { ...previous, text: previous.text + fragment };
    } else {
      parts.push({ kind: "text", partId: `text:${sequence}:${offset}`, messageId, ordinal: parts.length, status: "streaming", text: fragment });
    }
    offset = end;
  }
}

/** Every message in a transcript, including those inside divergence branches. */
export function transcriptMessages(items: readonly TranscriptItem[]): ReplicatedMessageView[] {
  return items.flatMap(item => item.kind === "message"
    ? [item.message]
    : item.divergence.branches.flatMap(branch => transcriptMessages(branch.items)));
}

/**
 * The transcript with every queued turn the chat has already moved past shown
 * as not sent. A later turn on the same line that its executor took up means
 * this one will never run in order; without this it would read as running
 * forever, for example when its executor was a device identity since replaced.
 * A turn its executor actually starts reports its own state again.
 */
export function withOvertakenTurnsSettled(items: readonly TranscriptItem[]): TranscriptItem[] {
  const overtaken = new Set<string>();
  // Walk each line from its end. `startedAfter` says a descendant was taken up.
  const walk = (line: readonly TranscriptItem[], startedAfter: boolean): boolean => {
    let after = startedAfter;
    for (let index = line.length - 1; index >= 0; index--) {
      const item = line[index]!;
      if (item.kind === "message") {
        const message = item.message;
        if (message.role !== "user" || !message.runId || !message.runState) continue;
        if (message.runState === "queued") {
          if (after) overtaken.add(message.runId);
        } else {
          after = true;
        }
      } else {
        // Items after a divergence descend from every branch; items before it
        // are ancestors of every branch.
        let branchStarted = false;
        for (const branch of item.divergence.branches) branchStarted = walk(branch.items, after) || branchStarted;
        after ||= branchStarted;
      }
    }
    return after;
  };
  walk(items, false);
  if (!overtaken.size) return [...items];
  const settle = (line: readonly TranscriptItem[]): TranscriptItem[] => line.map(item => item.kind === "message"
    ? item.message.runId && overtaken.has(item.message.runId) && item.message.runState === "queued"
      ? { ...item, message: { ...item.message, runState: "not_run_diverged" } }
      : item
    : { ...item, divergence: { ...item.divergence, branches: item.divergence.branches.map(branch => ({ ...branch, items: settle(branch.items) })) } });
  return settle(items);
}

/**
 * The transcript with replies still being written. A stream gives way to the
 * logged reply, and goes away when its run is over.
 */
export function withLiveReplies(items: readonly TranscriptItem[], streams: readonly LiveReply[]): TranscriptItem[] {
  const result = withOvertakenTurnsSettled(items);
  if (!streams.length) return result;
  const messages = transcriptMessages(items);
  for (const stream of streams) {
    if (messages.some(message => message.messageId === stream.messageId)) continue;
    const turn = messages.find(message => message.runId === stream.runId);
    if (turn?.runState && !OPEN_RUN_STATES.has(turn.runState)) continue;
    const live: TranscriptItem = { kind: "message", key: `msg:${stream.messageId}`, message: {
      messageId: stream.messageId, nodeId: turn?.nodeId ?? stream.messageId, role: "assistant",
      authorDeviceId: null, authorDeviceName: null,
      executorDeviceId: turn?.executorDeviceId ?? null, executorDeviceName: turn?.executorDeviceName ?? null,
      runId: stream.runId, runState: "running", status: "streaming", text: stream.text, parts: [...stream.parts],
      finishReason: null, createdAt: turn?.createdAt ?? new Date(0).toISOString(),
      displayOrdinal: turn?.displayOrdinal ?? messages.length + 1, admission: null,
    } };
    const after = result.findIndex(item => item.kind === "message" && item.message.runId === stream.runId);
    result.splice(after < 0 ? result.length : after + 1, 0, live);
  }
  return result;
}
