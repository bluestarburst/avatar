import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowLeft, Phone, Split } from "lucide-react";
import type { ReplicatedMessageLike, TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { transcriptMessages, withLiveReplies, type ConversationWorkspaceClientSnapshot, type ProfileTemplate } from "@assistant/core/conversation";
import { latestReplyDiagnostics } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { toBeautifulMessage } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { getChatDiagnosticsPreference, subscribeChatDiagnostics } from "../appearance.js";
import { Button, StatusText } from "../design/index.js";
import { useReplicatedTranscript, type ReplicatedTranscriptSource } from "../replicatedHistory/useReplicatedTranscript.js";
import { ChatDiagnosticsBar, type ActiveChatDiagnostics } from "@assistant/ui";
import { ConversationPanel, type ConversationPanelMessage } from "./ConversationPanel.js";
import { StatusMark, WorkerNavigation, workerName, type WorkerNavigationValue } from "./WorkerLinks.js";
import { collectWorkers, type WorkerLink } from "./workerThreads.js";
import { useLiveReplyDiagnostics } from "../liveReplyDiagnostics.js";

type ThreadProps = {
  replication: ReplicatedTranscriptSource | undefined;
  projections: ConversationWorkspaceClientSnapshot["projections"];
  viewingDeviceId?: string;
  profileTemplates?: ReadonlyMap<string, ProfileTemplate>;
  showDiagnostics?: boolean;
  resolveDiagnostics?: (profileId?: string) => ActiveChatDiagnostics;
  loadToolResultImage?: Parameters<typeof ConversationPanel>[0]["loadToolResultImage"];
  onOpenReport?: Parameters<typeof ConversationPanel>[0]["onOpenReport"];
  /** Routes this computer chose for its open runs, by run id. */
  liveRoutes?: Readonly<Record<string, string>>;
  /** Offered on a voice call's messages, which are this conversation's own. A worker's are only read. */
  messageActions?: Pick<Parameters<typeof ConversationPanel>[0], "speakingMessageId" | "onSpeak" | "onStopSpeaking" | "onDeleteMessages">;
};

/** A worker's own thread, read through the same projection and replica subscription as any other. */
function WorkerTranscript({ worker, replication, projections, viewingDeviceId, profileTemplates, diagnostics, loadToolResultImage, onOpenReport, liveRoutes, messageActions }: ThreadProps & {
  worker: WorkerLink;
  /** Where this worker's profile runs; shown below its thread with its newest reply's speed. */
  diagnostics?: ActiveChatDiagnostics;
}) {
  const projection = projections[worker.threadId];
  const replicated = useReplicatedTranscript(replication, worker.threadId);
  const transcript = replicated?.conversationId === worker.threadId
    ? {
        items: withLiveReplies(replicated.items, projection?.streaming ?? []) as unknown as TranscriptItem<ReplicatedMessageLike>[],
        viewingDeviceId,
      }
    : undefined;
  const messages: ConversationPanelMessage[] = (projection?.messages ?? []).map(message => {
    const live = ["final", "error", "cancelled"].includes(message.status) ? undefined
      : projection?.streaming.find(stream => stream.messageId === message.messageId);
    return {
      id: message.messageId, historyOrdinal: message.messageOrdinal, role: message.role,
      text: live?.text || message.text, parts: live?.parts.length ? live.parts : message.parts,
      status: live ? "streaming" : message.status === "queued" ? "pending" : message.status,
    };
  });
  const shown = transcript ? transcriptMessages(transcript.items as never) as unknown as ReplicatedMessageLike[] : undefined;
  // The workers this worker asked, so its messages to them open their threads too.
  const workers = collectWorkers({ parentId: worker.threadId, projections, parentMessages: shown ?? projection?.messages });
  const liveReply = useLiveReplyDiagnostics({
    runs: diagnostics ? projection?.runs : undefined,
    streaming: diagnostics ? projection?.streaming : undefined,
    routes: liveRoutes ?? {},
    fallbackRoute: diagnostics ? [diagnostics.hostName, diagnostics.engineModel].filter(Boolean).join(" · ") || undefined : undefined,
  });
  if (!(transcript?.items.length ?? messages.length)) {
    return <StatusText className="px-6 pt-28 text-center">No messages from this {worker.callId ? "call" : "worker"} are on this device yet.</StatusText>;
  }
  const reply = !diagnostics ? undefined : liveReply ?? latestReplyDiagnostics(shown ? shown.map(toBeautifulMessage) : messages);
  return <>
    <ConversationPanel
      topInset={76}
      conversational={Boolean(worker.callId)}
      callId={worker.callId}
      showThinking={profileTemplates?.get(worker.profileId ?? "")?.showThinking ?? false}
      showSpeechAction={Boolean(worker.callId)}
      messages={messages}
      transcript={transcript}
      workers={workers}
      streaming={projection?.conversation.latestRunState === "running"}
      loadToolResultImage={loadToolResultImage}
      onOpenReport={onOpenReport}
      onSpeak={() => undefined}
      onStopSpeaking={() => undefined}
      {...(worker.callId ? messageActions : undefined)}
    />
    {diagnostics ? <div className="mx-auto w-full max-w-[720px] shrink-0 px-3 pb-2">
      <ChatDiagnosticsBar {...diagnostics} reply={reply} />
    </div> : null}
  </>;
}

/** The thread a worker was asked from: the main chat's, or the worker above it. */
function askedFrom(threadId: string): string {
  return threadId.slice(0, threadId.lastIndexOf(":task:"));
}

const entryKey = (link: WorkerLink) => link.callId ?? link.threadId;

/**
 * Shows one worker's thread, or one voice call, over the main chat. The main chat stays mounted, so
 * its scroll position and draft are still there on the way back.
 */
export function WorkerStage({ conversationId, workers, approval, children, onWorkerThreadChange, showDiagnostics: showDiagnosticsProp, resolveDiagnostics, ...thread }: ThreadProps & {
  conversationId: string | undefined;
  workers: readonly WorkerLink[];
  /** Pending decisions stay reachable while a worker is shown. */
  approval: ReactNode;
  children: ReactNode;
  onWorkerThreadChange?(threadId: string | undefined): void;
}) {
  const storedDiagnostics = useSyncExternalStore(subscribeChatDiagnostics, getChatDiagnosticsPreference);
  const showDiagnostics = showDiagnosticsProp ?? storedDiagnostics;
  // Each worker opened from the one shown before it, so Back retraces the way in.
  const [opened, setOpened] = useState<{ conversationId: string | undefined; path: WorkerLink[] }>();
  const path = opened && opened.conversationId === conversationId ? opened.path.map(link => {
    if (link.callId) return link;
    const parent = askedFrom(link.threadId);
    const siblings = parent === conversationId ? workers : collectWorkers({ parentId: parent, projections: thread.projections });
    return siblings.find(candidate => candidate.threadId === link.threadId) ?? link;
  }) : [];
  const worker = path.at(-1);
  const above = path.at(-2);
  const workerDiagnostics = showDiagnostics && worker && !worker.callId && resolveDiagnostics
    ? resolveDiagnostics(worker.profileId ?? conversationId)
    : undefined;
  const openThreadId = worker?.threadId;
  const openKey = worker && entryKey(worker);
  const stageRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const returnRef = useRef<{ element: HTMLElement | null; threadId: string }>(undefined);

  useEffect(() => {
    onWorkerThreadChange?.(openThreadId);
    return () => onWorkerThreadChange?.(undefined);
  }, [openThreadId, onWorkerThreadChange]);

  useEffect(() => {
    if (openKey) {
      backRef.current?.focus();
      return;
    }
    const target = returnRef.current;
    returnRef.current = undefined;
    if (!target) return;
    // The row may have been re-rendered while the worker was shown.
    const element = target.element?.isConnected ? target.element
      : [...stageRef.current?.querySelectorAll<HTMLElement>("[data-worker-thread]") ?? []]
        .find(candidate => candidate.dataset.workerThread === target.threadId)
        ?? stageRef.current?.querySelector<HTMLElement>("textarea");
    element?.focus({ preventScroll: true });
  }, [openKey]);

  const navigation = useMemo<WorkerNavigationValue>(() => {
    const open = (next: WorkerLink) => {
      returnRef.current = {
        element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
        threadId: next.threadId,
      };
      setOpened(current => {
        const shown = current && current.conversationId === conversationId ? current.path : [];
        // A worker already on the way in is returned to, never opened twice.
        const at = shown.findIndex(link => entryKey(link) === entryKey(next));
        return { conversationId, path: at >= 0 ? shown.slice(0, at + 1) : [...shown, next] };
      });
    };
    return { openThreadId, open, openCall: (callId, title) => {
      if (conversationId) open({ callId, taskId: callId, threadId: conversationId, title, profileName: "Voice call",
        profileId: conversationId, parentTurnId: null, status: { label: "", tone: "muted" } });
    } };
  }, [openThreadId, conversationId]);
  const close = () => setOpened(current => current && current.path.length > 1
    ? { ...current, path: current.path.slice(0, -1) } : undefined);

  return <WorkerNavigation.Provider value={navigation}>
    <div ref={stageRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col" inert={Boolean(worker)} style={worker ? { visibility: "hidden" } : undefined}>
        {children}
      </div>
      {worker ? <section
        aria-label={worker.callId ? worker.title : `${workerName(worker)} thread: ${worker.title}`}
        className="absolute inset-0 flex flex-col bg-page text-ink"
        onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.preventDefault();
          close();
        }}
      >
        <nav aria-label={worker.callId ? "Voice call" : "Worker thread"} className="pointer-events-none absolute inset-x-0 top-[calc(var(--assistant-window-controls-clearance,0px)+10px)] z-20 flex flex-col items-center gap-1.5 px-4">
          <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full border border-border bg-popover py-1 pl-1 pr-3 text-xs shadow-sm">
            <Button ref={backRef} variant="ghost" size="sm" className="rounded-full"
              aria-label={above ? `Back to ${workerName(above)}` : "Back to conversation"} onClick={close}>
              <ArrowLeft aria-hidden="true" />Back
            </Button>
            {worker.callId ? <>
              <Phone aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate font-medium">{worker.title}</span>
            </> : <>
              <Split aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-medium">{workerName(worker)}</span>
              <span className="min-w-0 truncate text-muted-foreground">{worker.title}</span>
              <span role="status"><StatusMark status={worker.status} /></span>
            </>}
          </div>
        </nav>
        <WorkerTranscript key={openKey} worker={worker} diagnostics={workerDiagnostics} {...thread} />
        {approval ? <div className="mx-auto w-full max-w-[720px] shrink-0 px-3">{approval}</div> : null}
      </section> : null}
    </div>
  </WorkerNavigation.Provider>;
}
