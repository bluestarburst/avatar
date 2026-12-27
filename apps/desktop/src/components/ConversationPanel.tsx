import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { BeautifulMessage, type MessageFailure } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { AgentDirectory } from "@assistant/beautiful-ui/site/AgentMessageMarker";
import {
  isBookkeepingRow,
  TranscriptItemView,
  toBeautifulMessage,
  useDivergenceSelection,
  useRegenerate,
  withFailuresOnPrompts,
  withoutBookkeepingRows,
  type ReplicatedMessageLike,
  type TranscriptItem,
} from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { VoiceCallMarker } from "@assistant/beautiful-ui/site/VoiceCallMarker";
import { voiceCallItems, voiceCallOf, withVoiceCalls } from "@assistant/beautiful-ui/site/voiceCalls";
import { FloatingAgentScreen } from "@assistant/beautiful-ui/site/FloatingAgentScreen";
import LoadingState from "@assistant/beautiful-ui/primitives/LoadingState";
import type { ConversationPart } from "@assistant/ui";
import { LiveSelectionActions } from "@assistant/beautiful-ui/primitives/SelectionActions";
import { selectionActionDraft, useTranscriptSelection } from "@assistant/beautiful-ui/site/useTranscriptSelection";
import { TranscriptSkeleton, useTranscriptHistory, type TranscriptHistoryLoader } from "./TranscriptHistory.js";
import { useAgentDirectory, WorkerLinks, WorkerNavigation } from "./WorkerLinks.js";
import { everyMessage, markedDeliveries, messageEntries, placeWorkers, transcriptEntries, type PlacedWorker, type WorkerLink } from "./workerThreads.js";
import { loadNativeReport } from "../tauriBridge.js";
import type { DesktopUiState } from "../uiState.js";

export type ConversationPanelMessage = DesktopUiState["messages"][number] & {
  historyOrdinal?: string;
  createdAt?: string;
  parts?: readonly ConversationPart[];
  status?: "pending" | "streaming" | "final" | "cancelled" | "error";
  failure?: MessageFailure;
};

/** Top-level replicated items rendered per page in transcript mode. */
export const TRANSCRIPT_PAGE_ITEMS = 200;
const TRANSCRIPT_FIRST_INDEX = 1_000_000;

/**
 * Transcript-mode paging over the replicated projection, which the native
 * store already holds in full. The window grows toward older items when the
 * list reaches its start; `firstItemIndex` moves with the window start so
 * Virtuoso keeps the scroll anchor, and appended items never shift it.
 */
export function useTranscriptWindow<T>(items: readonly T[] | undefined, pageItems = TRANSCRIPT_PAGE_ITEMS) {
  const total = items?.length ?? 0;
  const [start, setStart] = useState(() => Math.max(0, total - pageItems));
  const clamped = Math.min(start, Math.max(0, total - 1));
  return {
    items: items?.slice(clamped),
    firstItemIndex: TRANSCRIPT_FIRST_INDEX + clamped,
    hasOlder: clamped > 0,
    loadOlder: () => setStart(current => Math.max(0, Math.min(current, total) - pageItems)),
  };
}

async function loadReportMarkdown(report: import("@assistant/core/conversation").MarkdownReport): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await loadNativeReport(report));
}

export function ConversationPanel({ topInset = 20, messages: latestMessages, streaming, loading = false, historyHasMore = false, onLoadHistoryPage, conversational = true, showThinking, showSpeechAction = true, showDiagnostics = false, screenFrame, loadToolResultImage, onOpenReport, speakingMessageId, onSpeak, onStopSpeaking, onRetry, onDeleteMessages, onRecommendationDraft, transcript, onAskAgain, workers, callId }: {
  topInset?: number;
  messages: readonly ConversationPanelMessage[];
  streaming: boolean;
  loading?: boolean;
  historyHasMore?: boolean;
  onLoadHistoryPage?: TranscriptHistoryLoader;
  conversational?: boolean;
  showThinking?: boolean;
  showSpeechAction?: boolean;
  showDiagnostics?: boolean;
  screenFrame?: { captureId: string; dataUrl: string };
  loadToolResultImage?: import("@assistant/beautiful-ui/primitives/useToolResultImages").ToolResultImageLoader;
  onOpenReport?: (report: import("@assistant/core/conversation").MarkdownReport) => Promise<void>;
  speakingMessageId?: string;
  onSpeak(messageId: string, text: string): void;
  onStopSpeaking(): void;
  onRetry?(messageId: string): void | Promise<void>;
  /** Remove recorded messages from the conversation on every device. */
  onDeleteMessages?(messageIds: string[]): void | Promise<void>;
  onRecommendationDraft?(draft: string): void | Promise<void>;
  /** Replicated projection. When set, its items render in place of `messages`, with divergence notices. */
  transcript?: { items: readonly TranscriptItem<ReplicatedMessageLike>[]; viewingDeviceId?: string | null };
  onAskAgain?(message: ReplicatedMessageLike): void;
  /** Workers started from this thread, linked between its messages. */
  workers?: readonly WorkerLink[];
  /** Show only what was said in this voice call. Without it each call is one marker. */
  callId?: string;
}) {
  const navigation = useContext(WorkerNavigation);
  const divergenceSelection = useDivergenceSelection(transcript?.viewingDeviceId);
  const { regenerated, regenerateFor } = useRegenerate(latestMessages.at(-1)?.id, onRetry);
  // Worker reports (kept for placement and status), title bookkeeping and empty failed replies are not rows.
  const shownItems = useMemo(() => {
    if (!transcript) return undefined;
    const rows = withoutBookkeepingRows(transcript.items);
    return withFailuresOnPrompts(callId ? voiceCallItems(rows, callId) : withVoiceCalls(rows), regenerated);
  }, [transcript?.items, regenerated, callId]);
  const transcriptWindow = useTranscriptWindow(shownItems);
  const history = useTranscriptHistory(latestMessages, historyHasMore, onLoadHistoryPage);
  const messages = history.messages;
  const [showHistoryLoading, setShowHistoryLoading] = useState(false);
  useEffect(() => {
    setShowHistoryLoading(false);
    if (!history.loading) return;
    // Fast local reads should not flash a loading surface over an otherwise stable transcript.
    const timer = window.setTimeout(() => setShowHistoryLoading(true), 150);
    return () => window.clearTimeout(timer);
  }, [history.loading]);
  const virtualRootRef = useRef<HTMLDivElement>(null);
  const virtualRef = useRef<VirtuosoHandle>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const captureScroller = useCallback((element: HTMLElement | Window | null) => {
    setScroller(element instanceof HTMLElement ? element : null);
  }, []);
  const pinnedRef = useRef(true);
  const draggingRef = useRef(false);
  const lastMessage = messages.at(-1);
  const transcriptMode = "virtualized";
  const { selection, dismiss } = useTranscriptSelection(
    virtualRootRef,
    Boolean(onRecommendationDraft),
    transcriptMode,
    `${messages[0]?.id ?? ""}:${lastMessage?.id ?? ""}`,
  );
  const selectionActions = selection && onRecommendationDraft ? (
    <LiveSelectionActions
      key={selection.text}
      selection={selection}
      onAction={(action) => onRecommendationDraft(selectionActionDraft(action, selection.text))}
      onClose={() => { window.getSelection()?.removeAllRanges(); dismiss(); }}
    />
  ) : null;
  const latestMessage = latestMessages.at(-1);
  const latestItem = transcript?.items.at(-1);
  const latestLogged = latestItem?.kind === "message" ? latestItem.message : undefined;
  const contentSignature = `${latestMessages.length}:${latestMessage?.id ?? ""}:${latestMessage?.text.length ?? 0}:${latestMessage?.parts?.map((part) => `${part.partId}:${part.status}:${"text" in part ? part.text.length : ""}`).join(",") ?? ""}:${streaming}:${transcript?.items.length ?? ""}:${latestItem?.key ?? ""}:${latestLogged?.text.length ?? ""}:${latestLogged?.parts.length ?? ""}`;

  const previousCount = useRef(transcript?.items.length ?? latestMessages.length);
  const follow = useCallback(() => {
    if (!scroller || history.historical || !pinnedRef.current || draggingRef.current) return;
    requestAnimationFrame(() => {
      if (pinnedRef.current && !draggingRef.current) scroller.scrollTop = scroller.scrollHeight;
    });
  }, [scroller, history.historical]);
  useEffect(() => {
    if (!scroller) return;
    let frame = 0;
    let touchY = 0;
    const updateAfterDown = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        pinnedRef.current = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 32;
      });
    };
    const onWheel = (event: WheelEvent) => { if (event.deltaY < 0) pinnedRef.current = false; else if (event.deltaY > 0) updateAfterDown(); };
    const onTouchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY ?? 0; };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? touchY;
      if (y > touchY) pinnedRef.current = false; else if (y < touchY) updateAfterDown();
      touchY = y;
    };
    const onKey = (event: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event.key)) pinnedRef.current = false;
      else if (["ArrowDown", "PageDown", "End", " "].includes(event.key)) updateAfterDown();
    };
    const onPointerDown = (event: PointerEvent) => { if (event.target === scroller) draggingRef.current = true; };
    const onPointerUp = () => { if (draggingRef.current) { draggingRef.current = false; updateAfterDown(); } };
    const onScroll = () => {
      if (draggingRef.current) pinnedRef.current = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 32;
    };
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    scroller.addEventListener("keydown", onKey);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      scroller.removeEventListener("keydown", onKey);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [scroller]);
  useLayoutEffect(() => {
    const count = transcript?.items.length ?? latestMessages.length;
    const firstPopulation = previousCount.current === 0 && count > 0;
    previousCount.current = count;
    if (firstPopulation) pinnedRef.current = true;
    follow();
  }, [contentSignature, transcript?.items, latestMessages.length, follow]);

  // A worker the agent messaged is marked where it was called; the rest are linked.
  const workerPlacement = useMemo(() => {
    const marked = markedDeliveries(transcript ? everyMessage(transcript.items) : history.messages);
    return placeWorkers((workers ?? []).filter((worker) => !worker.deliveryIds?.some((id) => marked.has(id))),
      transcript ? transcriptEntries(transcript.items) : messageEntries(history.messages));
  }, [workers, transcript?.items, history.messages]);
  const agentDirectory = useAgentDirectory(workers);
  // Rows older than everything belong above the first message, not above a later page of it.
  const leadingWorkers = callId || (transcript ? transcriptWindow.hasOlder : historyHasMore) || !workerPlacement.leading.length
    ? undefined : workerPlacement.leading;

  // A hidden row in paged history keeps a sliver of a row, so the pager's indexes stay true.
  const renderBubble = (message: ConversationPanelMessage) => {
    const call = voiceCallOf(message.id);
    if (call?.end && !callId) return <VoiceCallMarker callId={call.callId} text={message.text}
      onOpen={navigation ? () => navigation.openCall(call.callId, message.text) : undefined} />;
    return isBookkeepingRow(message) || call?.end || call?.callId !== callId ? <div aria-hidden="true" className="h-px" /> : <BeautifulMessage
      conversational={conversational}
      showThinking={showThinking}
      showSpeechAction={showSpeechAction}
      showDiagnostics={showDiagnostics}
      message={message}
      pending={!history.historical && streaming && message.id === lastMessage?.id && message.role === "assistant" && !message.text}
      speaking={speakingMessageId === message.id}
      onSpeak={(text) => onSpeak(message.id, text)}
      onStopSpeaking={onStopSpeaking}
      onRetry={history.historical ? undefined : regenerateFor(message)}
      onDelete={transcript && onDeleteMessages
        ? () => onDeleteMessages([message.id, ...(message.failure ? [message.failure.messageId] : [])]) : undefined}
      onRecommendationDraft={onRecommendationDraft}
      loadToolResultImage={loadToolResultImage}
      loadReport={loadReportMarkdown}
      onOpenReport={onOpenReport}
    />;
  };
  /** A call's marker also carries the links of every message it stands for. */
  const linkedAt = (placed: ReadonlyMap<string, PlacedWorker[]>, key: string) => {
    const call = callId ? undefined : voiceCallOf(key.replace(/^msg:/, ""));
    return call?.end ? [...placed].flatMap(([from, linked]) => voiceCallOf(from.replace(/^msg:/, ""))?.callId === call.callId ? linked : [])
      : placed.get(key) ?? [];
  };
  const renderMessage = (message: ConversationPanelMessage) => {
    // A failed reply shown on its prompt leaves its workers there too.
    const linked = [message.id, message.failure?.messageId ?? ""].flatMap((id) => linkedAt(workerPlacement.afterMessage, id));
    return linked.length ? <>{renderBubble(message)}<WorkerLinks workers={linked} /></> : renderBubble(message);
  };

  const renderTranscriptItem = (item: TranscriptItem<ReplicatedMessageLike>) => <TranscriptItemView
    item={item}
    selection={divergenceSelection}
    renderMessage={(message) => renderMessage(toBeautifulMessage(message))}
    onAskAgain={onAskAgain}
  />;

  const awaitingReply = !history.historical && streaming && lastMessage?.role === "user" && voiceCallOf(lastMessage.id)?.callId === callId;
  const components = useMemo(() => ({
    Header: ({ context }: { context?: readonly PlacedWorker[] }) => <>
      <div aria-hidden="true" style={{ height: topInset }} />
      <WorkerLinks workers={context} />
    </>,
    Footer: () => <>
      {awaitingReply ? <div className="mx-auto w-full max-w-[720px] px-4 py-2"><LoadingState label="Working" /></div> : null}
      <div aria-hidden="true" style={{ height: conversational ? "calc(var(--assistant-composer-height, 0px) + 2rem)" : 16 }} />
    </>,
  }), [topInset, conversational, awaitingReply]);
  return <AgentDirectory.Provider value={agentDirectory}><div ref={virtualRootRef} className="relative flex min-h-0 flex-1 flex-col" data-transcript-mode="virtualized" data-transcript-total={shownItems?.length ?? messages.length}>
    {history.error ? <p role="alert" className="absolute inset-x-4 top-2 z-10 rounded-xl bg-background/95 px-4 py-2 text-sm text-destructive-foreground shadow-sm">{history.error}</p> : null}
    {loading ? <TranscriptSkeleton /> : <Virtuoso
      ref={virtualRef}
      scrollerRef={captureScroller}
      className="min-h-0 flex-1 overscroll-x-contain overscroll-y-none"
      aria-label="Conversation"
      data={(transcriptWindow.items ?? messages) as readonly (ConversationPanelMessage | TranscriptItem<ReplicatedMessageLike>)[]}
      firstItemIndex={transcript ? transcriptWindow.firstItemIndex : history.firstItemIndex}
      startReached={transcript ? (transcriptWindow.hasOlder ? transcriptWindow.loadOlder : undefined) : history.loadOlder}
      endReached={transcript ? undefined : history.loadNewer}
      rangeChanged={transcript ? undefined : history.rangeChanged}
      itemSize={(element) => element.getBoundingClientRect().height}
      style={{ overflowAnchor: "none" }}
      increaseViewportBy={{ top: 600, bottom: 600 }}
      minOverscanItemCount={4}
      computeItemKey={(_index, item) => "kind" in item ? item.key : item.id}
      initialTopMostItemIndex={Math.max(0, (transcriptWindow.items?.length ?? messages.length) - 1)}
      followOutput={false}
      atBottomThreshold={32}
      totalListHeightChanged={follow}
      context={leadingWorkers}
      itemContent={(_index, item) => {
        const content = "kind" in item ? renderTranscriptItem(item) : renderMessage(item);
        const failed = "kind" in item && item.kind === "message" ? item.message.failure : undefined;
        const after = ["kind" in item ? item.key : item.id, failed ? `msg:${failed.messageId}` : ""]
          .flatMap((key) => linkedAt(workerPlacement.afterEntry, key));
        return after.length ? <>{content}<WorkerLinks workers={after} /></> : content;
      }}
      components={components}
    />}
    {showHistoryLoading && history.loading ? <div className={`pointer-events-none absolute inset-x-4 z-10 mx-auto max-w-[720px] rounded-xl bg-background/95 shadow-sm ${history.loading === "older" ? "top-2" : "bottom-2"}`}>
      <TranscriptSkeleton compact label={history.loading === "older" ? "Loading earlier messages" : "Loading newer messages"} />
    </div> : null}
    {selectionActions}
    {screenFrame ? <FloatingAgentScreen anchor={virtualRootRef} {...screenFrame} /> : null}
  </div></AgentDirectory.Provider>;
}
