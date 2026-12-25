import {
  logConversation, mainThreadId, DEFAULT_AGENT_ID, readLogWorkspace, taskThreadId,
  InMemoryExecutorStore, taskTitle, type ApprovalStateEvent, type CommitPromptInput, type ConversationRunSummary,
  type ConversationWorkspaceController, type ExecutorStore, type LogConversation, type LogWorkspaceAgent,
  type ReplicatedMessageView, type ReplicatedTranscript,
} from "@assistant/core/conversation";
import { ConversationHostService, type ConversationHostServiceOptions } from "../../src/conversationHostService.js";
import type { DesktopConversationWorkspaceController } from "../../src/desktopConversationWorkspaceController.js";

type Execution = NonNullable<ConversationHostServiceOptions["replicatedExecution"]>;

interface Thread {
  messages: ReplicatedMessageView[];
  title?: string;
  updatedAtMs: number;
}

/**
 * An in-memory replicated log for tests that are about running turns, not about
 * replication. It holds what the native log would and reads it back through the
 * same projection the apps use. Replication is covered against the real store.
 */
export class TurnLog {
  private readonly turns: CommitPromptInput[] = [];
  private readonly admitted = new Map<string, ConversationRunSummary>();
  private readonly closed = new Set<string>();
  private readonly threads = new Map<string, Thread>();
  private listener = () => {};
  /** Latest approval register by permission request, as the executor's own log holds them. */
  readonly approvals = new Map<string, ApprovalStateEvent>();
  /** Every register write, in order. */
  readonly approvalWrites: ApprovalStateEvent[] = [];
  readonly execution: Execution;

  constructor(overrides: Partial<Execution> = {}, private readonly hostDeviceId = "desktop-1") {
    this.execution = {
      approvalRegisters: async conversationId => [...this.approvals.values()]
        .filter(register => !conversationId || register.conversationId === conversationId)
        .map(register => structuredClone(register)),
      recordApproval: async (approval, executorEpoch) => {
        const register: ApprovalStateEvent = { ...structuredClone(approval), kind: "approval_state",
          executorDeviceId: this.hostDeviceId, executorEpoch, revision: String(this.approvalWrites.length + 1) };
        this.approvals.set(approval.permissionRequestId, register);
        this.approvalWrites.push(register);
      },
      closeApprovals: async (conversationId, runId, _epoch, live) => {
        for (const register of this.approvals.values()) {
          if (register.status === "pending" && (!conversationId || register.conversationId === conversationId)
            && (!runId || register.runId === runId) && !live?.has(register.runId)) register.status = "cancelled";
        }
      },
      readRunAdmission: async () => "ready",
      reserveSessionRun: async () => ({ decision: "ready" }),
      pendingTurns: async () => this.turns.filter(turn => !this.admitted.has(turn.userMessageId) && !this.closed.has(turn.userMessageId)),
      subscribe: listener => { this.listener = listener; return () => { this.listener = () => {}; }; },
      submitLocalTurn: async (conversationId, text) => {
        const id = globalThis.crypto.randomUUID();
        this.accept({ commandId: id, subjectDigest: "b".repeat(64), conversationId, senderDeviceId: this.hostDeviceId, userMessageId: id,
          assistantMessageId: `${id}:reply`, runId: `${id}:run`, text, harnessKind: "hermes", createdAtMs: Date.now() });
        return { nodeId: id, runId: `${id}:run` };
      },
      removeMessages: async (conversationId, messageIds) => {
        const thread = this.thread(conversationId);
        thread.messages = thread.messages.filter(message => !messageIds.includes(message.messageId));
        this.listener();
      },
      recordRunState: async (run, state, _epoch, errorCode) => this.setState(run.conversationId, run.userMessageId, state, errorCode),
      recordSettled: async ({ run, reply }) => {
        if (run.errorCode === "not_run_diverged") return;
        this.setState(run.conversationId, run.userMessageId, run.state, run.errorCode);
        const thread = this.thread(run.conversationId);
        const turn = thread.messages.find(message => message.messageId === run.userMessageId);
        if (!turn) return;
        thread.messages = thread.messages.filter(message => message.messageId !== reply.messageId);
        const index = thread.messages.findIndex(message => message.messageId === turn.messageId);
        thread.messages.splice(index + 1, 0, this.view(thread, {
          messageId: reply.messageId, nodeId: turn.nodeId, role: "assistant", authorDeviceId: this.hostDeviceId, runId: run.runId,
          status: reply.status, text: reply.text, finishReason: reply.finishReason,
          parts: reply.parts.map(({ messageId: _messageId, ordinal: _ordinal, ...part }) => part),
          runState: run.state, runErrorCode: run.errorCode,
        }));
      },
      recordCompletion: async (conversationId, messageId, text, resultReports) => {
        const thread = this.thread(conversationId);
        if (thread.messages.some(message => message.messageId === messageId)) return;
        thread.messages.push(this.view(thread, { messageId, nodeId: messageId, role: "system", authorDeviceId: this.hostDeviceId,
          text: text || " ", parts: [{ kind: "text", partId: "p0", text: text || " ", ...(resultReports.length ? { resultReports } : {}) }] }));
      },
      recordTask: async event => {
        const id = taskThreadId(event.parentThreadId, event.taskId);
        if (event.phase === "started") {
          const thread = this.thread(id);
          thread.title = taskTitle(event.brief);
          if (thread.messages.some(message => message.messageId === event.userMessageId)) return;
          thread.messages.push(this.view(thread, { messageId: event.userMessageId, nodeId: event.userMessageId, role: "user",
            authorDeviceId: this.hostDeviceId, runId: event.runId, runState: "running", text: event.brief,
            parts: [{ kind: "text", partId: "p0", text: event.brief }] }));
          return;
        }
        const parent = this.thread(event.parentThreadId);
        const nodeId = `task-report:${event.taskId}`;
        if (parent.messages.some(message => message.messageId === nodeId)) return;
        parent.messages.push(this.view(parent, { messageId: nodeId, nodeId, role: "system", authorDeviceId: this.hostDeviceId,
          text: event.summary, parts: [{ kind: "text", partId: "p0", text: event.summary }] }));
      },
      transcript: async conversationId => this.transcript(conversationId),
      readLog: agent => this.readLog(agent),
      ...overrides,
      recordDiverged: async (run, epoch) => {
        this.closed.add(run.userMessageId);
        this.setState(run.conversationId, run.userMessageId, "not_run_diverged", null);
        await overrides.recordDiverged?.(run, epoch);
      },
      recordAdmitted: async (run, epoch) => {
        this.admitted.set(run.userMessageId, run);
        this.setState(run.conversationId, run.userMessageId, "queued", null);
        await overrides.recordAdmitted?.(run, epoch);
      },
    };
  }

  /** An accepted turn reaches the executor through the log. */
  accept(turn: CommitPromptInput): void {
    if (!this.turns.some(known => known.userMessageId === turn.userMessageId)) {
      this.turns.push(turn);
      const thread = this.thread(turn.conversationId);
      thread.messages.push(this.view(thread, { messageId: turn.userMessageId, nodeId: turn.userMessageId, role: "user",
        authorDeviceId: turn.senderDeviceId, runId: turn.runId, text: turn.text, runState: "queued",
        parts: [{ kind: "text", partId: "p0", text: turn.text }] }));
    }
    this.listener();
  }

  run(userMessageId: string): ConversationRunSummary | undefined { return this.admitted.get(userMessageId); }

  /** A thread with nothing in it yet, so it shows. */
  open(conversationId: string, title?: string): void {
    this.thread(conversationId).title ??= title;
  }

  transcript(conversationId: string): ReplicatedTranscript | null {
    const thread = this.threads.get(conversationId);
    if (!thread) return null;
    return { contract: "assistant.replicated-transcript/1", conversationId, accountWorkspaceId: "test", projectionDigest: "a".repeat(64),
      completeness: "complete", pendingParentCount: 0, ...(thread.title ? { metadata: { title: thread.title } } : {}),
      items: thread.messages.map(message => ({ kind: "message" as const, key: `msg:${message.messageId}`, message: structuredClone(message) })) };
  }

  readonly readLog = async (agent: LogWorkspaceAgent = { hostDeviceId: this.hostDeviceId, hostEpoch: "epoch" }): Promise<LogConversation[]> =>
    readLogWorkspace({
      projections: async () => [...this.threads].map(([conversationId, thread]) => ({ conversationId,
        projectionDigest: "a".repeat(64), completeness: "complete" as const, lastActivityMs: thread.updatedAtMs })),
      transcript: async conversationId => this.transcript(conversationId),
    }, agent);

  private thread(conversationId: string): Thread {
    let thread = this.threads.get(conversationId);
    if (!thread) this.threads.set(conversationId, thread = { messages: [], updatedAtMs: Date.now() });
    return thread;
  }

  private view(thread: Thread, message: Partial<ReplicatedMessageView> & Pick<ReplicatedMessageView, "messageId" | "nodeId" | "role" | "text">): ReplicatedMessageView {
    thread.updatedAtMs = Date.now();
    return { authorDeviceId: null, authorDeviceName: null, executorDeviceId: this.hostDeviceId, executorDeviceName: "Desktop",
      runId: null, runState: null, runErrorCode: null, status: "final", parts: [], finishReason: null,
      createdAt: new Date().toISOString(), displayOrdinal: thread.messages.length + 1, admission: "offline", ...message };
  }

  private setState(conversationId: string, turnId: string, state: ReplicatedMessageView["runState"], errorCode: string | null): void {
    const thread = this.thread(conversationId);
    thread.messages = thread.messages.map(message => message.nodeId === turnId ? { ...message, runState: state, runErrorCode: errorCode } : message);
    thread.updatedAtMs = Date.now();
  }
}

const logs = new WeakMap<ConversationHostService, TurnLog>();

/** A host service whose log is a `TurnLog` and whose run ledger is in memory unless given one. */
export function hostService(options: Omit<ConversationHostServiceOptions, "replicatedExecution" | "repository">
  & { log?: TurnLog; repository?: ExecutorStore }): ConversationHostService {
  const { log = new TurnLog({}, options.hostDeviceId), repository = new InMemoryExecutorStore(), ...rest } = options;
  const service = new ConversationHostService({ ...rest, repository, replicatedExecution: log.execution });
  logs.set(service, log);
  return service;
}

/** For services an assembly built around its own `TurnLog`. */
export function registerLog(service: ConversationHostService, log: TurnLog): void {
  logs.set(service, log);
}

export function turnLog(service: ConversationHostService): TurnLog {
  const log = logs.get(service);
  if (!log) throw new Error("This service was not built with hostService().");
  return log;
}

/** The thread as any device reads it. */
export function history(service: ConversationHostService, conversationId: string): LogConversation {
  const metadata = service.workspaceMetadata!;
  return logConversation(conversationId, turnLog(service).transcript(conversationId),
    { hostDeviceId: metadata.hostDeviceId, hostEpoch: metadata.hostEpoch });
}

/** A turn this computer had already taken before a service starts: in the log and in its run ledger. */
export async function admittedTurn(log: TurnLog, repository: ExecutorStore, turn: CommitPromptInput): Promise<ConversationRunSummary> {
  log.accept(turn);
  const { run } = await repository.admitRun({ conversationId: turn.conversationId, runId: turn.runId, userMessageId: turn.userMessageId,
    assistantMessageId: turn.assistantMessageId, requestedByDeviceId: turn.senderDeviceId, harnessKind: turn.harnessKind, createdAtMs: turn.createdAtMs });
  await log.execution.recordAdmitted!(run, "epoch");
  return run;
}

/** Write a prompt into the service's log and wait until the service has admitted it. */
export async function loggedPrompt(service: ConversationHostService, input: CommitPromptInput): Promise<{ run: ConversationRunSummary | undefined }> {
  const log = turnLog(service);
  log.accept(input);
  await service.admitReplicatedTurns();
  return { run: log.run(input.userMessageId) };
}

/** A prompt a paired device wrote into the thread, as the executor receives it from the log. */
export async function clientPrompt(service: ConversationHostService, senderDeviceId: string, conversationId: string, text: string) {
  const id = globalThis.crypto.randomUUID();
  const input: CommitPromptInput = { commandId: id, subjectDigest: "b".repeat(64), conversationId, senderDeviceId, userMessageId: id,
    assistantMessageId: `${id}:reply`, runId: `${id}:run`, text, harnessKind: "hermes", createdAtMs: Date.now() };
  await loggedPrompt(service, input);
  return { commandId: input.commandId, messageId: input.userMessageId, assistantMessageId: input.assistantMessageId, runId: input.runId, conversationId };
}

/** Another thread in the log; the Assistant's main thread when asked for. */
export function hostThread(service: ConversationHostService, title: string, conversationMode: "chat" | "assistant" = "chat"):
  { conversationId: string } {
  const conversationId = conversationMode === "assistant" ? mainThreadId(DEFAULT_AGENT_ID) : globalThis.crypto.randomUUID();
  turnLog(service).open(conversationId, title);
  return { conversationId };
}

/** `hostThread`, then selected on the desktop as a user would. */
export async function chatRow(controller: DesktopConversationWorkspaceController, service: ConversationHostService, title: string):
  Promise<{ conversationId: string }> {
  const thread = hostThread(service, title);
  await controller.refresh();
  await controller.selectConversation(thread.conversationId);
  return thread;
}

/** What a paired device holds once the log has replicated to it. */
export async function replicate(client: ConversationWorkspaceController, service: ConversationHostService): Promise<void> {
  client.store.setConversations(await turnLog(service).readLog({ hostDeviceId: service.workspaceMetadata!.hostDeviceId,
    hostEpoch: service.workspaceMetadata!.hostEpoch }));
  client.store.setApprovals(await service.approvals());
}

/** A permission the harness asked for, written as the executor would. */
export async function askedApproval(service: ConversationHostService, input: {
  permissionRequestId: string; conversationId: string; runId: string; approvalSubjectDigest: string;
  title: string; description: string; toolCallId?: string; command?: string; allowSession?: boolean; allowAlways?: boolean;
}): Promise<void> {
  await turnLog(service).execution.recordApproval!({
    ...input, toolCallId: input.toolCallId ?? "tool", command: input.command ?? null,
    allowSession: input.allowSession ?? false, allowAlways: input.allowAlways ?? false, requestedAtMs: Date.now(), status: "pending",
    decidedAtMs: null, decidedByDeviceId: null, decisionCommandId: null, decisionDigest: null,
  }, service.workspaceMetadata!.hostEpoch);
}
