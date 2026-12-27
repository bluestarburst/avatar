import { createContext, useCallback, useContext, type ReactNode } from "react";
import type { AgentDelivery, AgentRecipient } from "@assistant/beautiful-ui/site/AgentMessageMarker";
import { Check, ChevronRight, CircleAlert, CircleSlash, Split, TriangleAlert } from "lucide-react";
import { Spinner, cn } from "../design/index.js";
import type { PlacedWorker, WorkerLink, WorkerStatus } from "./workerThreads.js";

export type WorkerNavigationValue = { openThreadId?: string; open(worker: WorkerLink): void; openCall(callId: string, title: string): void };

export const WorkerNavigation = createContext<WorkerNavigationValue | null>(null);

export function StatusMark({ status }: { status: WorkerStatus }) {
  const Icon = status.tone === "done" ? Check : status.tone === "failed" ? CircleAlert
    : status.tone === "attention" ? TriangleAlert : status.tone === "muted" ? CircleSlash : null;
  return <span className={cn("inline-flex shrink-0 items-center gap-1",
    status.tone === "failed" && "text-destructive-foreground", status.tone === "attention" && "text-warning-foreground")}>
    {Icon ? <Icon aria-hidden="true" className="size-3" /> : <Spinner className="size-3" />}
    {status.label}
  </span>;
}

export const workerName = (worker: WorkerLink) => worker.profileName ?? "Worker";

/** Gives each message to another agent its worker's name, status and thread. */
export function useAgentDirectory(workers: readonly WorkerLink[] | undefined) {
  const navigation = useContext(WorkerNavigation);
  return useCallback((delivery: AgentDelivery): AgentRecipient => {
    const worker = delivery.deliveryId ? workers?.find(candidate => candidate.deliveryIds?.includes(delivery.deliveryId!)) : undefined;
    if (!worker) return {};
    return {
      ...(worker.profileName ? { name: worker.profileName } : {}),
      status: worker.status,
      ...(navigation ? { thread: { id: worker.threadId, title: worker.title, open: () => navigation.open(worker) } } : {}),
    };
  }, [workers, navigation]);
}

/** The quiet links between messages, one for each worker that no message there names. */
export function WorkerLinks({ workers }: { workers: readonly PlacedWorker[] | undefined }) {
  const navigation = useContext(WorkerNavigation);
  if (!workers?.length) return null;
  return <div className="mx-auto flex w-full max-w-[720px] flex-col items-center gap-0.5 px-4 py-1.5">
    {workers.map(({ worker, approximate }) => <button
      key={worker.threadId}
      type="button"
      data-worker-thread={worker.threadId}
      onClick={() => navigation?.open(worker)}
      aria-label={`Open ${workerName(worker)}: ${worker.title}, ${worker.status.label}${approximate ? ", start point unknown" : ""}`}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs text-muted-foreground outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Split aria-hidden="true" className="size-3.5 shrink-0" />
      {worker.profileName ? <span className="shrink-0 font-medium text-foreground">{worker.profileName}</span> : null}
      <span className="min-w-0 truncate">{worker.title}</span>
      <span aria-hidden="true">·</span>
      <StatusMark status={worker.status} />
      {approximate ? <span className="shrink-0 text-faint-foreground">· start point unknown</span> : null}
      <ChevronRight aria-hidden="true" className="size-3.5 shrink-0" />
    </button>)}
  </div>;
}

/** Content that belongs to the main thread's footer only while that thread is the one shown. */
export function MainThreadOnly({ children }: { children: ReactNode }) {
  return useContext(WorkerNavigation)?.openThreadId ? null : children;
}
