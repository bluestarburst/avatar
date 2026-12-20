import { useEffect, useRef, useState } from "react";
import type { ConversationPanelMessage } from "./ConversationPanel.js";

export interface TranscriptHistoryPage {
  messages: readonly ConversationPanelMessage[];
  hasMore: boolean;
}
export type TranscriptHistoryLoader = (before?: string) => Promise<TranscriptHistoryPage>;
type CachedPage = TranscriptHistoryPage & { index: number };
const WINDOW_PAGES = 3;
const PREFETCH_ROWS = 10;
type VisibleRange = { startIndex: number; endIndex: number };

/** Three storage pages; only cursor bookmarks survive eviction. No transcript copy in browser storage. */
export function useTranscriptHistory(messages: readonly ConversationPanelMessage[], hasMore: boolean, loadPage?: TranscriptHistoryLoader) {
  const [pages, setPages] = useState<CachedPage[]>([{ index: 0, messages: [], hasMore: true }]);
  const [firstItemIndex, setFirstItemIndex] = useState(1_000_000);
  const [loading, setLoading] = useState<"older" | "newer">();
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  const inFlight = useRef(false);
  const visibleRange = useRef<VisibleRange | undefined>(undefined);
  const checkRange = useRef<() => void>(() => {});
  const boundaries = useRef(new Map<number, string | undefined>([[0, undefined]]));
  useEffect(() => () => { generation.current++; }, []);
  const effective = pages.map(page => page.index === 0 ? { ...page, messages, hasMore: hasMore && page.hasMore } : page);
  const oldest = effective.at(-1)!;
  const newest = effective[0]!;
  const load = async (direction: "older" | "newer") => {
    if (!loadPage || inFlight.current) return;
    const index = direction === "older" ? oldest.index + 1 : newest.index - 1;
    if (index < 0 || (direction === "older" && !oldest.hasMore)) return;
    const before = direction === "older"
      ? (oldest.index === 0 ? oldest.messages.slice(-50)[0] : oldest.messages[0])?.historyOrdinal
      : boundaries.current.get(index);
    if (direction === "older" && !before) return;
    inFlight.current = true; setLoading(direction); setError(undefined);
    const observed = ++generation.current;
    try {
      const result = await loadPage(before);
      if (observed !== generation.current) return;
      if (!result.messages.length) {
        if (direction === "older") setPages(current => current.map(page => page.index === oldest.index ? { ...page, hasMore: false } : page));
        return;
      }
      boundaries.current.set(index, before);
      const incoming = { ...result, index };
      const next = direction === "older" ? [...pages, incoming] : [incoming, ...pages];
      const removed = next.length > WINDOW_PAGES ? (direction === "older" ? next.shift() : next.pop()) : undefined;
      const removedCount = removed ? effective.find(page => page.index === removed.index)?.messages.length ?? 0 : 0;
      const range = visibleRange.current;
      const count = effective.reduce((sum, page) => sum + page.messages.length, 0);
      // A fast reversal can bring the opposite page back on screen while storage is reading.
      // Discard that read rather than evicting any visible (or overscanned) row.
      if (removed && range && (direction === "older"
        ? range.endIndex >= firstItemIndex + count - removedCount
        : range.startIndex < firstItemIndex + removedCount)) return;
      // Virtuoso uses this absolute index to preserve the visible row when prepending/removing rows.
      setFirstItemIndex(current => direction === "older" ? current - result.messages.length : current + removedCount);
      setPages(next.map(page => page.index === 0 ? { ...page, messages: [] } : page));
    } catch {
      if (observed === generation.current) setError("History could not be loaded. Scroll away and back to retry.");
    } finally {
      if (observed === generation.current) { inFlight.current = false; setLoading(undefined); }
    }
  };
  checkRange.current = () => {
    const range = visibleRange.current;
    if (!range) return;
    const count = effective.reduce((sum, page) => sum + page.messages.length, 0);
    if (range.startIndex <= firstItemIndex + PREFETCH_ROWS) void load("older");
    else if (range.endIndex >= firstItemIndex + count - 1 - PREFETCH_ROWS) void load("newer");
  };
  // Recheck a reversed direction after the outstanding read settles; errors wait for user scrolling.
  useEffect(() => { if (!loading && !error) checkRange.current(); }, [loading, error]);
  return {
    rangeChanged: (range: VisibleRange) => { visibleRange.current = range; checkRange.current(); },
    messages: [...effective].reverse().flatMap(page => page.messages), firstItemIndex, loading, error,
    historical: newest.index > 0,
    loadOlder: () => void load("older"), loadNewer: () => void load("newer"),
  };
}

export function TranscriptSkeleton({ label = "Loading messages", compact = false }: { label?: string; compact?: boolean }) {
  return <div role="status" aria-label={label} aria-busy="true" className="grid gap-5 p-4">
    {(compact ? [0] : [0, 1, 2]).map(row => <div key={row} aria-hidden="true" className={`grid w-4/5 gap-2 ${row % 2 ? "ml-auto" : ""}`}>
      <div aria-hidden="true" className="animate-pulse rounded-md bg-hover-strong h-4 w-3/4 motion-reduce:animate-none" />
      <div aria-hidden="true" className="animate-pulse rounded-md bg-hover-strong h-4 w-full motion-reduce:animate-none" />
      <div aria-hidden="true" className="animate-pulse rounded-md bg-hover-strong h-4 w-1/2 motion-reduce:animate-none" />
    </div>)}
  </div>;
}
