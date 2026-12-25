import { useRef, type CSSProperties } from "react";
import { transcriptMessages, type ReplicatedTranscript } from "@assistant/core/conversation";

/** Rows that arrive together follow each other in, newest last. Older ones than this are off screen. */
const MAX_TOGETHER = 10;
const STAGGER_MS = 40;
/** After this every row has arrived and is simply there, so mounting it again does not play it again. */
export const ARRIVED_AFTER_MS = 900;

export const MESSAGE_ENTER_CLASS = "mobile-message-enter";
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const GLIDE_MS = 380;
/** A tall reply glides in from no further than this, so the top of the chat never empties. */
const MAX_GLIDE_PX = 120;

export interface MessageEntrances {
  /** Changes whenever a message arrives after the first ones. */
  readonly arrivals: number;
  of(messageId: string): { className: string; style: CSSProperties } | undefined;
}

/**
 * Which messages should animate in: the newest ones when a chat first shows, then each one that
 * is sent or synced. Older history loaded above, and rows a virtual list mounts again, stay still.
 */
export function useMessageEntrances(messageIds: readonly string[], now: () => number = () => performance.now()): MessageEntrances {
  const known = useRef(new Set<string>());
  const entering = useRef(new Map<string, { at: number; order: number }>());
  const arrivals = useRef(0);
  const firstKnown = messageIds.findIndex((id) => known.current.has(id));
  const fresh = messageIds.filter((id, index) => index > firstKnown && !known.current.has(id));
  if (fresh.length) {
    const at = now();
    if (firstKnown < 0) {
      known.current.clear();
      entering.current.clear();
    } else arrivals.current += 1;
    fresh.slice(-MAX_TOGETHER).forEach((id, order) => entering.current.set(id, { at, order }));
  }
  // Only ever grows within one chat: a reply that moves from its live stream to the log is not new.
  if (messageIds.length !== known.current.size || fresh.length) for (const id of messageIds) known.current.add(id);
  return {
    arrivals: arrivals.current,
    of(messageId) {
      const entrance = entering.current.get(messageId);
      if (!entrance) return undefined;
      if (now() - entrance.at > ARRIVED_AFTER_MS) {
        entering.current.delete(messageId);
        return undefined;
      }
      return { className: MESSAGE_ENTER_CLASS, style: { animationDelay: `${entrance.order * STAGGER_MS}ms` } };
    },
  };
}

/** The messages with something to show. A reply that is still only thinking arrives with its first words. */
export function visibleMessageIds(items: ReplicatedTranscript["items"]): string[] {
  return transcriptMessages(items)
    .filter((message) => message.role !== "assistant" || message.text || message.parts.length)
    .map((message) => message.messageId);
}

/** Moves the chat from where it was to where it now rests, so a new last row pushes the others up instead of jumping them.
 * Moves add up, because a virtual list makes room in more than one step. */
export function glideFrom(element: HTMLElement | null | undefined, distance: number): void {
  if (!element?.animate || Math.abs(distance) < 2) return;
  const from = Math.max(-MAX_GLIDE_PX, Math.min(MAX_GLIDE_PX, distance));
  element.animate([{ transform: `translateY(${from}px)` }, { transform: "none" }], { duration: GLIDE_MS, easing: EASE, composite: "add" });
}
