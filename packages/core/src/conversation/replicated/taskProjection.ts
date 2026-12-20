import {
  taskThreadId, threadStreamId,
  type ReplicaStreamId, type TaskStartedEvent, type TurnEvent,
} from "../replicatedHistoryContract.js";
import type { NativeReplicationStore } from "./nativeReplicationStore.js";

/**
 * Projection of a Hermes delegation session as a task thread.
 * Hermes owns the delegation; this only records, in the replicated log, that
 * the executing device started a task and what it reported. Users never start
 * tasks: callers are the adapter observers that already see Hermes' sessions.
 */
export interface TaskSession {
  agentId: string;
  /** Stable per delegation, for example a digest of the Hermes delivery id. */
  taskId: string;
  title: string;
  /** The parent thread's turn that the agent was answering. */
  parentTurnId: string | null;
  /** The device running the Hermes session; the only origin that may write it. */
  deviceId: string;
  /** The Hermes profile that runs the worker, when Hermes named it. */
  profileId?: string;
}

export type TaskOutcome = "complete" | "error" | "cancelled" | "interrupted";

/** A task's name: the brief's first line without Hermes' sender prefix, cut between words. */
export function taskTitle(brief: string, limit = 90): string {
  const line = brief.replace(/^Message from [^:\n]*:\s*/u, "").trimStart().split(/\r?\n/u)[0]!.trimEnd();
  if (line.length <= limit) return line || "Task";
  const space = line.lastIndexOf(" ", limit);
  return `${line.slice(0, space > 0 ? space : limit).trimEnd()}…`;
}

export function taskStartedEvent(task: TaskSession): { stream: ReplicaStreamId; event: TaskStartedEvent } {
  const thread = taskThreadId(task.agentId, task.taskId);
  return {
    stream: threadStreamId(thread),
    event: {
      kind: "task_started", conversationId: thread, taskId: task.taskId,
      title: task.title.slice(0, 512) || "Task", parentThreadId: task.agentId,
      parentTurnId: task.parentTurnId, startedByDeviceId: task.deviceId,
      ...(task.profileId ? { profileId: task.profileId } : {}),
    },
  };
}

/** The system turn appended to the parent thread when a task settles. */
export function taskReportTurn(task: TaskSession, input: {
  nodeId: string; parents: string[]; state: TaskOutcome; summary: string; nowMs: number;
}): TurnEvent {
  const text = `${task.title}: ${input.state === "complete" ? "finished" : input.state}\n${input.summary}`.slice(0, 200_000);
  return {
    kind: "turn", conversationId: task.agentId, nodeId: input.nodeId, parents: input.parents,
    authorDeviceId: task.deviceId, role: "system",
    authoredHlc: { wallMs: input.nowMs, counter: 0, deviceId: task.deviceId },
    executorDeviceId: null, runId: null, expectedExecutorEpoch: null, text, admission: "offline",
    taskReport: { taskId: task.taskId, state: input.state, summary: input.summary.slice(0, 20_000) },
  };
}

/**
 * Idempotent per task thread: the first valid start is the task's identity, so
 * a redelivered offer never writes a competing start with other attribution.
 */
export async function recordTaskStarted(store: NativeReplicationStore, task: TaskSession): Promise<void> {
  const { stream, event } = taskStartedEvent(task);
  if ((await store.transcript(event.conversationId))?.metadata?.task?.taskId === task.taskId) return;
  const result = await store.author(stream, event);
  if (result.outcome === "rejected") throw new Error("The task could not be recorded.");
}

/**
 * The brief the agent gave its worker, as the task thread's first turn, already
 * taken by the executor so it is never admitted from the log. Idempotent.
 */
export async function recordTaskBrief(
  store: NativeReplicationStore, task: TaskSession,
  input: { userMessageId: string; runId: string; executorEpoch: string; brief: string },
): Promise<void> {
  const thread = taskThreadId(task.agentId, task.taskId);
  if (await store.hasSpineNodes(thread, [input.userMessageId])) return;
  const turn = await store.author(threadStreamId(thread), {
    kind: "turn", conversationId: thread, nodeId: input.userMessageId, parents: await store.spineHeads(thread),
    authorDeviceId: task.deviceId, role: "user",
    authoredHlc: { wallMs: Date.now(), counter: 0, deviceId: task.deviceId },
    executorDeviceId: task.deviceId, runId: input.runId, expectedExecutorEpoch: input.executorEpoch,
    text: input.brief.slice(0, 200_000), admission: "offline",
  });
  const taken = await store.author(threadStreamId(thread), {
    kind: "run_state", conversationId: thread, runId: input.runId, turnNodeId: input.userMessageId,
    executorDeviceId: task.deviceId, executorEpoch: input.executorEpoch, revision: "1", state: "running", errorCode: null,
  });
  if (turn.outcome === "rejected" || taken.outcome === "rejected") throw new Error("The task brief could not be recorded.");
}

/** Idempotent per task: the node id is derived from the task id. */
export async function recordTaskReport(
  store: NativeReplicationStore, task: TaskSession, outcome: { state: TaskOutcome; summary: string; nowMs: number },
): Promise<void> {
  const nodeId = `task-report:${task.taskId}`;
  if (await store.hasSpineNodes(task.agentId, [nodeId])) return;
  const parents = await store.spineHeads(task.agentId);
  const result = await store.author(threadStreamId(task.agentId),
    taskReportTurn(task, { nodeId, parents, ...outcome }));
  if (result.outcome === "rejected") throw new Error("The task report could not be recorded.");
}
