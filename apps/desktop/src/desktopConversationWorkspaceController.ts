import {
  DEFAULT_AGENT_ID,
  InMemoryConversationWorkspaceClientStore,
  mainThreadId,
  conversationWorkspacePayloadDigest,
  conversationWorkspacePayloadSchema,
  recordedApprovalChoice,
  type ApprovalChoice,
  type ConversationWorkspaceClientSnapshot,
  type ConversationWorkspacePayload,
  type LogConversation,
  type LogWorkspaceAgent,
  type MemoryControlRequest,
  type MemoryControlResult,
  type MemoryProviderStatus,
} from "@assistant/core/conversation";
import {
  conversationStreamDelta,
  type ConversationHostService,
  type ConversationStreamProjection,
} from "./conversationHostService.js";

export interface DesktopConversationWorkspaceControllerOptions {
  hostDeviceId: string;
  accountId?: string;
  service: ConversationHostService;
  /** The threads of this device's replicated log. */
  readLog(agent: LogWorkspaceAgent): Promise<LogConversation[]>;
  now?: () => Date;
  createId?: () => string;
}

/**
 * What the desktop UI shows: the log of this device, the same history every
 * other device reads. Commands go to the host service in process; there is no
 * loopback OpenRTC route.
 */
export class DesktopConversationWorkspaceController {
  private readonly hostDeviceId: string;
  private readonly readLog: DesktopConversationWorkspaceControllerOptions["readLog"];
  private readonly service: ConversationHostService;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly store = new InMemoryConversationWorkspaceClientStore();
  private readonly draftStorageKey: string;
  private draftSaveTimer?: ReturnType<typeof setTimeout>;
  private refreshPromise?: Promise<void>;
  private refreshRequested = false;

  constructor(options: DesktopConversationWorkspaceControllerOptions) {
    this.hostDeviceId = options.hostDeviceId;
    this.draftStorageKey = `assistant.drafts.v1:${JSON.stringify([options.hostDeviceId, options.accountId])}`;
    this.readLog = options.readLog;
    this.service = options.service;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => globalThis.crypto.randomUUID());
    try {
      const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(this.draftStorageKey) ?? "null");
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        const drafts = Object.fromEntries(Object.entries(saved).filter(([, draft]) => typeof draft === "string"));
        this.store.hydrate({ drafts, outbox: [] });
      }
    } catch {
      // The composer still works in memory if local storage is unavailable.
    }
  }

  getSnapshot(): ConversationWorkspaceClientSnapshot {
    return this.store.viewSnapshot();
  }

  subscribe(listener: () => void): () => void {
    return this.store.subscribe(listener);
  }

  applyStream(event: ConversationStreamProjection): void {
    this.store.applyStreamDelta(conversationStreamDelta(event, this.now().toISOString()));
  }

  /** The host is done with a run, however it ended: its replies are no longer arriving. */
  endRun(runId: string): void {
    this.store.endRunStreams(runId);
  }

  applyStreamDelta(delta: Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>): void {
    this.store.applyStreamDelta(delta);
  }

  initialize(): Promise<void> {
    return this.refresh();
  }

  refresh(): Promise<void> {
    this.refreshRequested = true;
    if (this.refreshPromise) return this.refreshPromise;
    const refresh = (async () => {
      do {
        this.refreshRequested = false;
        await this.refreshFromLog();
      } while (this.refreshRequested);
    })().finally(() => {
      if (this.refreshPromise === refresh) this.refreshPromise = undefined;
    });
    this.refreshPromise = refresh;
    return refresh;
  }

  async openAssistantConversation(): Promise<{ conversationId: string }> {
    return this.ensureAssistantConversation();
  }

  /** The Assistant's one conversation is its main thread, named by its agent id. It needs no creation. */
  async ensureAssistantConversation(options: { select?: boolean } = {}): Promise<{ conversationId: string }> {
    const conversationId = mainThreadId(DEFAULT_AGENT_ID);
    await this.refresh();
    if (options.select !== false) this.store.selectConversation(conversationId);
    return { conversationId };
  }

  async selectConversation(conversationId: string): Promise<void> {
    this.store.selectConversation(conversationId);
  }

  clearActiveConversation(): void {
    this.store.clearActiveConversation();
  }

  setDraft(conversationId: string, draft: string): void {
    if (this.store.getDraft(conversationId) === draft) return;
    this.store.setDraft(conversationId, draft);
    clearTimeout(this.draftSaveTimer);
    this.draftSaveTimer = setTimeout(() => this.flushDrafts(), 250);
  }

  flushDrafts(): void {
    if (this.draftSaveTimer === undefined) return;
    clearTimeout(this.draftSaveTimer);
    this.draftSaveTimer = undefined;
    try {
      globalThis.localStorage?.setItem(this.draftStorageKey, JSON.stringify(this.store.intentSnapshot().drafts));
    } catch {
      // Keep the current draft available in memory.
    }
  }

  /**
   * Every prompt, typed or spoken, is a turn in the thread's replicated log. The
   * executor admits it from there; nothing else starts a run.
   */
  async sendPrompt(
    text: string,
    conversationId: string | null = this.store.selectedConversationId() ?? null,
    callId?: string,
  ): Promise<{ conversationId: string; runId: string }> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Prompt text is required.");
    const targetConversationId = conversationId ?? (await this.ensureAssistantConversation()).conversationId;
    const { runId } = await this.service.submitLocalTurn(targetConversationId, trimmed, callId);
    // Only the text just accepted leaves the draft. Typing since then, and a draft this prompt did not come from, stay.
    if (this.store.getDraft(targetConversationId).trim() === trimmed) {
      this.setDraft(targetConversationId, "");
      this.flushDrafts();
    }
    await this.refresh();
    return { conversationId: targetConversationId, runId };
  }

  /**
   * Regenerate: the failed response's prompt is written as a new turn, and the failed exchange leaves
   * the transcript on every device. The new turn is recorded first, so the prompt is never lost.
   */
  async retryPrompt(userMessageId: string, conversationId = this.store.selectedConversationId()) {
    if (!conversationId) throw new Error("Select a conversation before retrying a response.");
    const projection = this.store.viewSnapshot().projections[conversationId];
    const userMessage = projection?.messages.find((message) => message.messageId === userMessageId);
    const failed = projection?.runs.at(-1);
    if (!userMessage || userMessage.role !== "user" || !userMessage.text.trim()
      || !failed || failed.userMessageId !== userMessageId || !["error", "interrupted"].includes(failed.state)) {
      throw new Error("Only the latest failed response can be retried.");
    }
    const sent = await this.sendPrompt(userMessage.text, conversationId);
    await this.service.removeMessages(conversationId, [failed.userMessageId, failed.assistantMessageId]);
    await this.refresh();
    return sent;
  }

  async decideApproval(permissionRequestId: string, decision: ApprovalChoice): Promise<void> {
    const projection = Object.values(this.store.viewSnapshot().projections)
      .find((item) => item.approvals.some((approval) => approval.permissionRequestId === permissionRequestId));
    const approval = projection?.approvals.find((item) => item.permissionRequestId === permissionRequestId);
    if (!approval || (approval.status !== "pending" && !recordedApprovalChoice(approval.status))) {
      throw new Error("Approval request is no longer pending.");
    }
    if (!projection?.runs.some((run) => run.runId === approval.runId && run.state === "running")) {
      throw new Error("The response that requested this approval is no longer running.");
    }
    if (approval.status !== "pending") {
      const original = await this.service.savedApprovalDecision(approval.conversationId, permissionRequestId);
      if (!original || original.senderDeviceId !== this.hostDeviceId || original.decision !== decision) {
        throw new Error("The saved decision cannot be changed or recovered on this device.");
      }
      await this.service.decideApproval(original, { outcome: "selected", optionId: original.decision });
      await this.refresh();
      return;
    }
    const commandId = this.createId();
    const payload = conversationWorkspacePayloadSchema.parse({
      kind: "decide_approval",
      commandId,
      conversationId: approval.conversationId,
      runId: approval.runId,
      permissionRequestId,
      approvalSubjectDigest: approval.approvalSubjectDigest,
      decision,
    }) as Extract<ConversationWorkspacePayload, { kind: "decide_approval" }>;
    await this.service.decideApproval({
      commandId,
      subjectDigest: await conversationWorkspacePayloadDigest(payload),
      conversationId: approval.conversationId,
      runId: approval.runId,
      permissionRequestId,
      approvalSubjectDigest: approval.approvalSubjectDigest,
      senderDeviceId: this.hostDeviceId,
      decision,
      decidedAtMs: this.now().getTime(),
    }, {
      outcome: "selected",
      optionId: decision,
    });
    await this.refresh();
  }

  getMemoryStatus(
    conversationId = this.store.selectedConversationId(),
  ): Promise<MemoryProviderStatus> {
    if (!conversationId) {
      throw new Error("Select the Assistant timeline before opening memory.");
    }
    return this.service.getMemoryStatus(conversationId);
  }

  controlMemory(
    request: MemoryControlRequest,
    conversationId = this.store.selectedConversationId(),
  ): Promise<MemoryControlResult> {
    if (!conversationId) {
      throw new Error("Select the Assistant timeline before managing memory.");
    }
    return this.service.controlMemory(conversationId, request);
  }

  async cancelRun(conversationId: string, runId: string): Promise<void> {
    const result = await this.service.cancelRun({
      conversationId,
      runId,
      reason: "Cancelled on the desktop host.",
      cancelledAtMs: this.now().getTime(),
    });
    if (result.run.state === "cancelling") {
      await this.service.abortRunAfterCancellationAck(conversationId, runId);
    }
    await this.refresh();
  }

  private async refreshFromLog(): Promise<void> {
    const metadata = this.service.workspaceMetadata;
    if (!metadata) return;
    this.store.setConversations(await this.readLog({ hostDeviceId: this.hostDeviceId, hostEpoch: metadata.hostEpoch }));
    this.store.setApprovals(await this.service.approvals());
  }
}
