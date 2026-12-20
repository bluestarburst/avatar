import { z } from "zod";
import {
  conversationRunSummarySchema,
  conversationSummarySchema,
  canonicalConversationMessageSchema,
  type CanonicalConversationMessage,
  type ConversationRunSummary,
  type ConversationSummary,
} from "../workspaceProtocol.js";
import {
  DEFAULT_AGENT_ID, mainThreadId, taskThreadId,
  type ReplicatedMessageView, type ReplicatedTaskLink, type ReplicatedTranscript,
} from "../replicatedHistoryContract.js";
import { transcriptMessages, withOvertakenTurnsSettled } from "./liveTranscript.js";
import type { NativeReplicationStore } from "./nativeReplicationStore.js";

/**
 * A thread's summary as the UIs read it. A task thread also names the turn and
 * Hermes profile that started it. This stays a local projection: it is never
 * sent as a workspace protocol summary.
 */
export type LogConversationSummary = ConversationSummary & { task?: ReplicatedTaskLink };

/** One thread as the UIs read it: derived from its log, never stored. */
export interface LogConversation {
  conversation: LogConversationSummary;
  messages: CanonicalConversationMessage[];
  runs: ConversationRunSummary[];
}

/** The computer that executes the agent, as this device knows it. */
export interface LogWorkspaceAgent {
  hostDeviceId: string;
  hostEpoch: string;
}

/** Task threads kept in view besides the main threads, most recently active first. */
const TASK_THREAD_LIMIT = 20;
const EPOCH = new Date(0).toISOString();

const logId = z.string().min(1).max(128);
const taskLinkSchema = z.object({
  taskId: logId,
  parentThreadId: logId,
  parentTurnId: logId.nullable().catch(null),
  profileId: logId.optional().catch(undefined),
  startedByDeviceId: logId,
});

/** The task's start as the native projection verified it, for the thread it names only. */
function taskLink(conversationId: string, transcript: ReplicatedTranscript | null): ReplicatedTaskLink | undefined {
  const parsed = taskLinkSchema.safeParse(transcript?.metadata?.task);
  if (!parsed.success || taskThreadId(parsed.data.parentThreadId, parsed.data.taskId) !== conversationId) return undefined;
  const { profileId, ...link } = parsed.data;
  return profileId === undefined ? link : { ...link, profileId };
}

/** An agent's unprompted message is logged as a system turn; it is the agent speaking. */
function messageRole(message: ReplicatedMessageView): CanonicalConversationMessage["role"] {
  return message.role === "system" && message.messageId.startsWith("hermes-completion:") ? "assistant" : message.role;
}

function canonicalMessage(conversationId: string, message: ReplicatedMessageView): CanonicalConversationMessage | undefined {
  const parsed = canonicalConversationMessageSchema.safeParse({
    messageId: message.messageId,
    conversationId,
    messageOrdinal: String(message.displayOrdinal),
    role: messageRole(message),
    authorDeviceId: message.authorDeviceId,
    commandId: message.role === "user" ? message.nodeId : null,
    runId: message.runId,
    status: message.status,
    text: message.text,
    finishReason: message.finishReason ?? null,
    createdAt: message.createdAt,
    finalizedAt: message.status === "queued" || message.status === "streaming" ? null : message.createdAt,
    parts: (message.parts as Record<string, unknown>[]).map((part, ordinal) => ({
      status: "final", ...part, messageId: message.messageId, ordinal,
    })),
  });
  return parsed.success ? parsed.data : undefined;
}

export function logConversation(
  conversationId: string,
  transcript: ReplicatedTranscript | null,
  agent: LogWorkspaceAgent,
): LogConversation {
  const entries = transcript ? transcriptMessages(withOvertakenTurnsSettled(transcript.items)) : [];
  const messages = entries.flatMap(message => canonicalMessage(conversationId, message) ?? []);
  const runs = entries.flatMap(turn => {
    // A turn with no run state can never run: it is history, not a run.
    if (turn.role !== "user" || !turn.runId || !turn.runState) return [];
    const reply = entries.find(message => message.role === "assistant" && message.runId === turn.runId);
    const state = turn.runState === "not_run_diverged" ? "interrupted" : turn.runState;
    const open = state === "queued" || state === "running" || state === "cancelling";
    const parsed = conversationRunSummarySchema.safeParse({
      runId: turn.runId,
      conversationId,
      userMessageId: turn.messageId,
      assistantMessageId: reply?.messageId ?? `${turn.runId}:reply`,
      requestedByDeviceId: turn.authorDeviceId ?? agent.hostDeviceId,
      harnessKind: "hermes",
      state,
      startedAt: turn.createdAt,
      finishedAt: open ? null : reply?.createdAt ?? turn.createdAt,
      errorCode: turn.runState === "not_run_diverged" ? "not_run_diverged" : turn.runErrorCode ?? null,
      errorMessage: null,
    });
    return parsed.success ? [parsed.data] : [];
  });
  const main = conversationId === mainThreadId(DEFAULT_AGENT_ID);
  const latest = messages.at(-1);
  const latestRun = runs.at(-1);
  const gate = [...runs].reverse().find(run => run.state === "running" || run.state === "cancelling" || run.state === "queued");
  const createdAt = messages[0]?.createdAt ?? EPOCH;
  const updatedAt = latest?.createdAt ?? createdAt;
  const archived = transcript?.metadata?.archived === true;
  const conversation = conversationSummarySchema.parse({
    conversationId,
    conversationMode: main ? "assistant" : "chat",
    assistant: main ? {
      logicalAssistantId: `assistant:${agent.hostDeviceId}`,
      gate: gate ? { runId: gate.runId, commandId: gate.userMessageId, ownerDeviceId: gate.requestedByDeviceId,
        claimedAt: gate.startedAt ?? updatedAt } : null,
    } : null,
    hostDeviceId: agent.hostDeviceId,
    hostEpoch: agent.hostEpoch,
    title: (transcript?.metadata?.title?.trim() || (main ? "Assistant" : "Task")).slice(0, 512),
    titleSource: "generated",
    visibility: "all_paired_devices",
    revision: "1",
    headCursor: String(messages.length),
    latestMessageOrdinal: latest?.messageOrdinal ?? null,
    latestMessageId: latest?.messageId ?? null,
    latestPreview: latest?.text.slice(0, 256) ?? null,
    latestRunState: latestRun?.state ?? "idle",
    createdByDeviceId: agent.hostDeviceId,
    createdAt,
    updatedAt,
    archivedAt: archived ? updatedAt : null,
  });
  const task = taskLink(conversationId, transcript);
  return { conversation: task ? { ...conversation, task } : conversation, messages, runs };
}

/**
 * The main threads (the Assistant's and each profile's, even before a first turn,
 * so it can be opened and prompted) and recent task threads.
 */
export async function readLogWorkspace(
  store: Pick<NativeReplicationStore, "projections" | "transcript"> & Partial<Pick<NativeReplicationStore, "profileTemplates">>,
  agent: LogWorkspaceAgent,
): Promise<LogConversation[]> {
  const summaries = await store.projections();
  const agents = new Map((await store.profileTemplates?.() ?? []).flatMap(row => row.kind === "profile_template_put"
    ? [[mainThreadId(row.template.templateId), row.template.displayName] as const] : []));
  const tasks = summaries.filter(summary => summary.conversationId.includes(":task:"))
    .sort((left, right) => right.lastActivityMs - left.lastActivityMs).slice(0, TASK_THREAD_LIMIT);
  const ids = new Set([
    mainThreadId(DEFAULT_AGENT_ID),
    ...agents.keys(),
    ...summaries.filter(summary => !summary.conversationId.includes(":task:")).map(summary => summary.conversationId),
    ...tasks.map(summary => summary.conversationId),
  ]);
  return Promise.all([...ids].map(async id => {
    const thread = logConversation(id, await store.transcript(id), agent);
    const name = id === mainThreadId(DEFAULT_AGENT_ID) ? undefined : agents.get(id);
    return name ? { ...thread, conversation: { ...thread.conversation, title: name.slice(0, 512) } } : thread;
  }));
}
