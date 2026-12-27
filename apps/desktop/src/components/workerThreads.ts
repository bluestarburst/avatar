/*
 * What the main transcript shows for the workers an agent started:
 * one link per task thread, placed at the parent turn that started it. This is
 * a read-only view of the workspace projection and the parent's own log; Hermes
 * and the log stay the source of truth.
 */
import {
  DEFAULT_AGENT_ID,
  taskThreadId,
  type ConversationWorkspaceClientSnapshot,
} from "@assistant/core/conversation";
import { isBookkeepingRow, type ReplicatedMessageLike, type TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { agentDeliveries, agentStatus, MESSAGE_AGENT_TOOL, type AgentStatus } from "@assistant/beautiful-ui/site/AgentMessageMarker";

type Projections = ConversationWorkspaceClientSnapshot["projections"];
type Projection = Projections[string];

export type WorkerStatus = AgentStatus;

export interface WorkerLink {
  taskId: string;
  threadId: string;
  title: string;
  /** Absent when nothing recorded which Hermes profile ran the worker. */
  profileName?: string;
  profileId?: string;
  /** The Hermes Bot Mode deliveries this thread ran. */
  deliveryIds?: string[];
  status: WorkerStatus;
  /** The parent user turn the worker was handed from, when it was recorded. */
  parentTurnId: string | null;
  startedAt?: string;
  /** Set for a voice call shown on its own: its messages are part of `threadId`. */
  callId?: string;
}

const BUILT_IN_PROFILE_NAMES: Record<string, string> = {
  [DEFAULT_AGENT_ID]: "Avatar",
  default: "Execution",
  builder: "Builder",
  researcher: "Research",
  orchestrator: "Orchestrator",
};

const REPORT_PREFIX = "task-report:";

const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : undefined;
/** A thread with nothing logged yet reports the epoch, which is not a time. */
const realTime = (value: unknown) => typeof value === "string" && Date.parse(value) > 0 ? value : undefined;

function compactTitle(title: string): string {
  return title.replace(/^(Message from [^:]+:\s*|Research task:\s*)/i, "").trim() || "Task";
}

/** A profile's main thread carries its template's name. */
function profileName(profileId: string | undefined, projections: Projections): string | undefined {
  if (!profileId) return undefined;
  const template = profileId === DEFAULT_AGENT_ID ? undefined : projections[profileId]?.conversation.title;
  return template && template !== "Task" ? template : BUILT_IN_PROFILE_NAMES[profileId] ?? profileId;
}

function awaitsApproval(projection: Projection): boolean {
  return projection.approvals.some(approval => approval.status === "pending"
    && projection.runs.some(run => run.runId === approval.runId && run.state === "running"));
}

/** A finished task's report in the parent thread; the only trace here of one older than the loaded threads. */
function taskReports(messages: readonly unknown[]) {
  return messages.flatMap(value => {
    const message = record(value);
    const id = text(message?.messageId) ?? text(message?.id);
    if (!message || message.role !== "system" || !id?.startsWith(REPORT_PREFIX)) return [];
    const taskId = id.slice(REPORT_PREFIX.length);
    const heading = (text(message.text) ?? "").split("\n")[0]!;
    return [{
      taskId,
      title: compactTitle(heading.replace(/: (finished|error|cancelled|interrupted)$/, "")),
      state: text(record(message.taskReport)?.state) ?? / (error|cancelled|interrupted)$/.exec(heading)?.[1]
        ?? (heading.endsWith(": finished") ? "complete" : "idle"),
    }];
  });
}

export function collectWorkers({ parentId, projections, attribution = {}, parentMessages = [] }: {
  parentId: string | undefined;
  projections: Projections;
  /** Which profile this device saw take a task, for tasks logged without one. */
  attribution?: Readonly<Record<string, { sourceConversationId: string; profileId: string }>>;
  /** The parent thread's messages, from every branch. */
  parentMessages?: readonly unknown[];
}): WorkerLink[] {
  if (!parentId) return [];
  const prefix = taskThreadId(parentId, "");
  const workers = new Map<string, WorkerLink>();
  for (const [threadId, projection] of Object.entries(projections)) {
    // A worker's own workers are listed in its thread, not here.
    if (!threadId.startsWith(prefix) || threadId.slice(prefix.length).includes(":task:")) continue;
    const seen = attribution[threadId];
    if (seen && seen.sourceConversationId !== parentId) continue;
    const task = record(record(projection.conversation)?.task);
    if (task && text(task.parentThreadId) !== parentId) continue;
    const taskId = threadId.slice(prefix.length);
    const run = projection.runs.at(-1);
    const profileId = text(task?.profileId) ?? seen?.profileId;
    const name = profileName(profileId, projections);
    const startedAt = realTime(projection.conversation.createdAt);
    const deliveryIds = projection.runs.flatMap(({ runId }) => runId.startsWith("bot:") ? [runId.slice(4)] : []);
    workers.set(taskId, {
      taskId, threadId,
      title: compactTitle(projection.conversation.title),
      ...(profileId ? { profileId } : {}),
      ...(name ? { profileName: name } : {}),
      ...(deliveryIds.length ? { deliveryIds } : {}),
      status: agentStatus(projection.conversation.latestRunState, run?.errorCode, awaitsApproval(projection)),
      parentTurnId: text(task?.parentTurnId) ?? null,
      ...(startedAt ? { startedAt } : {}),
    });
  }
  for (const report of taskReports(parentMessages)) {
    if (workers.has(report.taskId)) continue;
    workers.set(report.taskId, {
      taskId: report.taskId, threadId: taskThreadId(parentId, report.taskId),
      title: report.title, status: agentStatus(report.state), parentTurnId: null,
    });
  }
  return [...workers.values()].sort((left, right) =>
    (left.startedAt ?? "").localeCompare(right.startedAt ?? "") || left.taskId.localeCompare(right.taskId));
}

export interface PlacementMessage {
  id: string;
  /** The user turn this message belongs to. */
  turnId?: string;
  createdAt?: string;
  /** A bookkeeping row, which the transcript does not show. */
  hidden?: boolean;
}

/** One top-level transcript row; a divergence holds one message list per branch. */
export interface PlacementEntry {
  key: string;
  lists: readonly (readonly PlacementMessage[])[];
}

function branchMessages(items: readonly TranscriptItem<ReplicatedMessageLike>[]): PlacementMessage[] {
  return items.flatMap(item => item.kind === "message"
    ? [{ id: item.message.messageId, turnId: text(record(item.message)?.nodeId), createdAt: text(record(item.message)?.createdAt),
        hidden: isBookkeepingRow(item.message) }]
    : item.divergence.branches.flatMap(branch => branchMessages(branch.items)));
}

export function transcriptEntries(items: readonly TranscriptItem<ReplicatedMessageLike>[]): PlacementEntry[] {
  return items.map(item => ({
    key: item.key,
    lists: item.kind === "message"
      ? [branchMessages([item])]
      : item.divergence.branches.map(branch => branchMessages(branch.items)),
  }));
}

/** Plain history is linear, so a reply belongs to the user message before it. */
export function messageEntries(messages: readonly { id: string; role: string; createdAt?: string }[]): PlacementEntry[] {
  let turn: string | undefined;
  return messages.map(message => {
    if (message.role === "user") turn = message.id;
    const own = message.role === "user" || message.role === "assistant" ? turn : message.id;
    return { key: message.id, lists: [[{ id: message.id, turnId: own, createdAt: message.createdAt, hidden: isBookkeepingRow(message) }]] };
  });
}

/** The deliveries a call in these messages already names, so a worker is marked once. */
export function markedDeliveries(messages: readonly { parts?: readonly unknown[] }[]): Set<string> {
  return new Set(messages.flatMap(message => (message.parts ?? []).flatMap(value => {
    const part = record(value);
    return part?.kind === "tool" && part.toolId === MESSAGE_AGENT_TOOL
      ? agentDeliveries(part).flatMap(delivery => delivery.deliveryId ?? []) : [];
  })));
}

/** Every message in a replicated transcript, including every branch. */
export function everyMessage(items: readonly TranscriptItem<ReplicatedMessageLike>[]): ReplicatedMessageLike[] {
  return items.flatMap(item => item.kind === "message" ? [item.message]
    : item.divergence.branches.flatMap(branch => everyMessage(branch.items)));
}

export interface PlacedWorker {
  worker: WorkerLink;
  /** True when the turn that started it is not known here, so its time placed it. */
  approximate: boolean;
}

export interface WorkerPlacement {
  /** Older than every message here. */
  leading: PlacedWorker[];
  afterMessage: Map<string, PlacedWorker[]>;
  afterEntry: Map<string, PlacedWorker[]>;
}

/**
 * Each worker goes after the turn that started it. Without one it goes after
 * the report it sent back, and failing that between top-level rows by time,
 * never inside a branch it cannot be tied to.
 */
export function placeWorkers(workers: readonly WorkerLink[], entries: readonly PlacementEntry[]): WorkerPlacement {
  const placement: WorkerPlacement = { leading: [], afterMessage: new Map(), afterEntry: new Map() };
  const add = (map: Map<string, PlacedWorker[]>, key: string, placed: PlacedWorker) =>
    map.set(key, [...(map.get(key) ?? []), placed]);
  for (const worker of workers) {
    const exact: PlacedWorker = { worker, approximate: false };
    if (worker.parentTurnId) {
      const inTurn = (message: PlacementMessage) => !message.hidden && message.turnId === worker.parentTurnId;
      // A reply still being written is its own row after the turn's, so the last row wins.
      const newestFirst = [...entries].reverse();
      const entry = newestFirst.find(candidate => candidate.lists.some(list => list.some(inTurn)));
      if (entry) {
        for (const id of new Set(entry.lists.flatMap(list => [...list].reverse().find(inTurn)?.id ?? []))) add(placement.afterMessage, id, exact);
        continue;
      }
    }
    // Its report is not shown, so the link takes the report's place.
    const report = `${REPORT_PREFIX}${worker.taskId}`;
    const reportedIn = entries.findIndex(entry => entry.lists.some(list => list.some(message => message.id === report)));
    if (reportedIn >= 0) {
      const list = entries[reportedIn]!.lists.find(candidate => candidate.some(message => message.id === report))!;
      const above = list.slice(0, list.findIndex(message => message.id === report)).reverse().find(message => !message.hidden);
      const previous = entries.slice(0, reportedIn).reverse().find(entry => entry.lists.some(rows => rows.some(message => !message.hidden)));
      if (above) add(placement.afterMessage, above.id, exact);
      else if (previous) add(placement.afterEntry, previous.key, exact);
      else placement.leading.push(exact);
      continue;
    }
    const startedAt = worker.startedAt;
    const shown = entries.filter(entry => entry.lists.some(list => list.some(message => !message.hidden)));
    const before = startedAt ? [...shown].reverse().find(entry => {
      const time = realTime(entry.lists[0]?.[0]?.createdAt);
      return time !== undefined && time <= startedAt;
    }) : shown.at(-1);
    const approximate = { worker, approximate: true };
    if (before) add(placement.afterEntry, before.key, approximate);
    else placement.leading.push(approximate);
  }
  return placement;
}
