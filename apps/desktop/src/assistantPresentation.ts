import { recordedApprovalChoice } from "@assistant/core/conversation";
import { conversationalAssistantText, findCancellableConversationRun } from "@assistant/core/presentation";
import { createAssistantPresentation, type AssistantPresentation, type AssistantPresentationCommand, type AssistantCallSnapshot, type AssistantPromptReadiness, type HostVoiceStatusEvidence } from "@assistant/core/presentation";
import type { DesktopConversationWorkspaceController } from "./desktopConversationWorkspaceController.js";

export interface PresentationVoiceSource {
  getSnapshot(): HostVoiceStatusEvidence;
  subscribe(listener: () => void): () => void;
}

export interface PresentationCallSource {
  getSnapshot(): AssistantCallSnapshot;
  subscribe(listener: () => void): () => void;
  dispatch(command: Extract<AssistantPresentationCommand, { kind: "call_control" }>): Promise<void>;
}

/** Bind a renderer to the already initialized host-local controller. */
export function createDesktopAssistantPresentation(
  controller: DesktopConversationWorkspaceController,
  voice?: PresentationVoiceSource,
): AssistantPresentation {
  if (voice) return createAssistantPresentation({
    getSnapshot: () => controller.getSnapshot(),
    getVoiceStatus: () => voice.getSnapshot(),
    subscribe(listener) {
      const workspaceStop = controller.subscribe(listener);
      const voiceStop = voice.subscribe(listener);
      return () => { workspaceStop(); voiceStop(); };
    },
    selectConversation: id => controller.selectConversation(id),
    sendPrompt: (text, id) => controller.sendPrompt(text, id),
    decideApproval: (id, decision) => controller.decideApproval(id, decision),
    cancelRun: (conversationId, runId) => controller.cancelRun(conversationId, runId),
  });
  return createAssistantPresentation(controller);
}


export interface PresentationPromptReadinessSource {
  getSnapshot(): AssistantPromptReadiness;
  subscribe(listener: () => void): () => void;
}

/** A subscribed view value populated from the canonical shell's existing readiness. */
export function createPresentationPromptReadinessSource() {
  let snapshot: AssistantPromptReadiness = { state: "unknown" };
  let disposed = false;
  const listeners = new Set<() => void>();
  function update(next: AssistantPromptReadiness) {
    if (disposed || (snapshot.state === next.state && snapshot.reason === next.reason)) return;
    snapshot = Object.freeze({ ...next });
    for (const listener of listeners) listener();
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { if (!disposed) listeners.add(listener); return () => { listeners.delete(listener); }; },
    update,
    dispose() { update({ state: "unknown" }); disposed = true; listeners.clear(); },
  };
}

export function projectDesktopPromptReadiness(evidence: {
  workspaceReady?: boolean;
  runtimeReady?: boolean;
  runtimeLoading?: boolean;
  archived?: boolean;
}): AssistantPromptReadiness {
  if (evidence.workspaceReady === undefined || evidence.runtimeReady === undefined) return { state: "unknown" };
  if (!evidence.workspaceReady) return { state: "not_ready", reason: "workspace_loading" };
  if (evidence.archived) return { state: "not_ready", reason: "conversation_archived" };
  if (!evidence.runtimeReady) return { state: "not_ready", reason: evidence.runtimeLoading ? "runtime_loading" : "runtime_unavailable" };
  return { state: "ready" };
}

/** Decorate the existing facade; never construct a controller, harness, or transport. */
export function withDesktopPromptReadiness(
  presentation: AssistantPresentation,
  readiness: PresentationPromptReadinessSource,
): AssistantPresentation {
  return {
    getSnapshot: () => ({ ...presentation.getSnapshot(), promptReadiness: readiness.getSnapshot() }),
    subscribe(listener) {
      const stopPresentation = presentation.subscribe(listener);
      const stopReadiness = readiness.subscribe(listener);
      let stopped = false;
      return () => { if (stopped) return; stopped = true; stopPresentation(); stopReadiness(); };
    },
    dispatch: command => presentation.dispatch(command),
  };
}

export interface DesktopPresentationContext {
  navigation: { openChat(): void; openApproval(): void; openPermissions(): void; closeShell(): void };
  shellOpen: boolean;
}

/** Navigation only reveals the same shell; it cannot decide an approval. */
export function createDesktopPresentationNavigation(
  selectChat: () => void,
  setShellOpen: (open: boolean) => void,
  focusApproval: () => void,
  openPermissions: () => void = selectChat,
): DesktopPresentationContext["navigation"] {
  return {
    openChat() { selectChat(); setShellOpen(true); },
    openApproval() { selectChat(); setShellOpen(true); focusApproval(); },
    openPermissions() { openPermissions(); setShellOpen(true); },
    closeShell() { setShellOpen(false); },
  };
}


/** A persona-only view of the existing host controller, independent of harness UI selection. */
export async function createDesktopPersonaPresentation(
  controller: DesktopConversationWorkspaceController,
  options: { readiness?: PresentationPromptReadinessSource; voice?: PresentationVoiceSource; call?: PresentationCallSource } = {},
): Promise<AssistantPresentation> {
  const { conversationId } = await controller.ensureAssistantConversation({ select: false });
  const identity = controller.getSnapshot().conversations.find(row => row.conversationId === conversationId)?.assistant?.logicalAssistantId;
  if (!identity) throw new Error("The canonical Assistant identity is unavailable.");
  function workspace() {
    const snapshot = controller.getSnapshot();
    const conversation = snapshot.conversations.find(row => row.conversationId === conversationId);
    if (conversation?.conversationMode !== "assistant" || conversation.assistant?.logicalAssistantId !== identity) {
      throw new Error("The canonical Assistant timeline is unavailable.");
    }
    // Authorized worker approvals remain actionable in the single companion
    // surface. Their operational transcripts and selectable chats stay hidden.
    const projections = Object.fromEntries(Object.entries(snapshot.projections).flatMap(([id, projection]) => {
      if (id === conversationId) return [[id, projection]];
      const approvals = projection.approvals.filter(approval => (approval.status === "pending" || recordedApprovalChoice(approval.status))
        && projection.runs.some(run => run.runId === approval.runId && run.state === "running"));
      return approvals.length ? [[id, { ...projection, messages: [], streaming: [], approvals,
        runs: projection.runs.filter(run => approvals.some(approval => approval.runId === run.runId)) }]] : [];
    }));
    return {
      ...snapshot,
      activeConversationId: conversationId,
      conversations: [conversation],
      projections,
      drafts: snapshot.drafts[conversationId] !== undefined ? { [conversationId]: snapshot.drafts[conversationId] } : {},
      outbox: snapshot.outbox.filter(record => record.conversationId === conversationId
        || (record.envelope.payload.kind === "decide_approval" && projections[record.conversationId])),
    };
  }
  const presentation = createAssistantPresentation({
    getSnapshot: workspace,
    getVoiceStatus: options.voice ? () => options.voice!.getSnapshot() : undefined,
    subscribe(listener) {
      const stopController = controller.subscribe(listener);
      const stopVoice = options.voice?.subscribe(listener);
      const stopCall = options.call?.subscribe(listener);
      return () => { stopController(); stopVoice?.(); stopCall?.(); };
    },
    selectConversation: async () => { throw new Error("Avatar conversation selection belongs to the harness interface."); },
    decideApproval: async (permissionRequestId, decision) => {
      const pending = Object.values(workspace().projections).some(projection => projection.approvals.some(approval =>
        approval.permissionRequestId === permissionRequestId
        && (approval.status === "pending" || recordedApprovalChoice(approval.status) === decision)
        && projection.runs.some(run => run.runId === approval.runId && run.state === "running")));
      if (!pending) throw new Error("Approval request is no longer pending.");
      await controller.decideApproval(permissionRequestId, decision);
    },
    sendPrompt: async (text, requestedConversationId) => {
      if (requestedConversationId !== undefined && requestedConversationId !== conversationId) {
        throw new Error("Avatar prompts must target the canonical Assistant timeline.");
      }
      workspace();
      await controller.sendPrompt(text, conversationId);
    },
    cancelRun: async (requestedConversationId, runId) => {
      if (requestedConversationId !== conversationId) throw new Error("Avatar cancellation must target the canonical Assistant timeline.");
      const run = workspace().projections[conversationId]?.runs.find(row => row.runId === runId);
      if (!run || !findCancellableConversationRun([run])) throw new Error("The canonical Assistant run is no longer active.");
      await controller.cancelRun(conversationId, runId);
    },
  });
  const facade = withDesktopPromptReadiness(presentation, options.readiness ?? {
    getSnapshot: () => ({ state: "unknown" }),
    subscribe: () => () => {},
  });
  return { ...facade, async dispatch(command) {
    if (command.kind === "call_control") {
      if (!options.call) throw new Error("Calling is unavailable on this host.");
      if (command.action === "start" && options.readiness?.getSnapshot().state !== "ready") throw new Error("Assistant is not ready for a call.");
      if (command.action !== "start" && command.sessionId !== options.call.getSnapshot().sessionId) throw new Error("This call has already ended.");
      await options.call.dispatch(command);
      return;
    }
    return facade.dispatch(command);
  }, getSnapshot() {
    const snapshot = facade.getSnapshot();
    if (options.call) snapshot.call = options.call.getSnapshot();
    const projection = snapshot.workspace.projections[conversationId];
    const spoken = new Map<string, { id: string; role: "user" | "assistant"; text: string }>();
    for (const message of projection?.messages ?? []) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      // Native profile results already contain the companion's conversational summary.
      // Only Hermes' stock delegation envelope is internal; retain that report
      // in canonical history without speaking it or inventing its outcome.
      const backgroundUpdate = message.role === "assistant" && message.status === "final"
        && message.runId === null && message.commandId === null
        && /^hermes-completion:[a-f0-9]{64}$/.test(message.messageId);
      if (backgroundUpdate && /^\s*\[ASYNC DELEGATION BATCH COMPLETE(?:\s*—[^\]\n]+)?\]/.test(message.text)) continue;
      const text = message.role === "user" ? message.text : conversationalAssistantText(message.text);
      if (text.trim()) spoken.set(message.messageId, { id: message.messageId, role: message.role, text: text.trim() });
      else if (message.role === "assistant" && message.text.trim()) {
        const pending = projection?.approvals.some(row => row.runId === message.runId && row.status === "pending");
        const failed = message.parts.some(part => part.kind === "tool" && part.toolStatus === "failed");
        spoken.set(message.messageId, { id: message.messageId, role: "assistant", text: pending
          ? "I need your approval before I can continue."
          : failed ? "That didn’t work. I don’t have a result to share yet." : "I don’t have a clear answer yet." });
      }
    }
    for (const stream of projection?.streaming ?? []) {
      if (projection?.messages.some(row => row.messageId === stream.messageId && ["final", "error", "interrupted"].includes(row.status))) continue;
      const text = conversationalAssistantText(stream.text);
      if (text.trim()) spoken.set(stream.messageId, { id: stream.messageId, role: "assistant", text: text.trim() });
    }
    snapshot.spokenMessages = [...spoken.values()];
    if (snapshot.workspace.conversations[0]?.archivedAt) return { ...snapshot, promptReadiness: { state: "not_ready", reason: "conversation_archived" } };
    return snapshot;
  } };
}
