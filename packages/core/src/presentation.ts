import type { ApprovalChoice } from "./conversation/replicated/approvalRegister.js";
import type { ConversationRunSummary } from "./conversation/workspaceProtocol.js";
import type { ConversationWorkspaceClientSnapshot } from "./conversation/workspaceClient.js";
import { projectTaskVoiceStatus, type HostVoiceStatusEvidence, type TaskVoiceStatusProjection } from "./presentation/taskVoiceProjection.js";
export * from "./presentation/taskVoiceProjection.js";
export { conversationalAssistantText } from "./conversation/personaConversation.js";
export type { MarkdownReport } from "./conversation/workspaceProtocol.js";
export type { ApprovalChoice };

export const ASSISTANT_PRESENTATION_CONTRACT_VERSION = 1 as const;

/** A view of an existing controller; never an engine or transport factory. */
export interface AssistantPresentationSource {
  getSnapshot(): ConversationWorkspaceClientSnapshot;
  subscribe(listener: () => void): () => void;
  selectConversation(conversationId: string): Promise<unknown>;
  sendPrompt(text: string, conversationId?: string): Promise<unknown>;
  decideApproval(permissionRequestId: string, decision: ApprovalChoice): Promise<unknown>;
  cancelRun?(conversationId: string, runId: string): Promise<unknown>;
  getVoiceStatus?(): HostVoiceStatusEvidence;
}

export type AssistantPresentationCommand =
  | { kind: "select_conversation"; conversationId: string }
  | { kind: "submit_prompt"; text: string; conversationId?: string }
  | { kind: "decide_approval"; permissionRequestId: string; decision: ApprovalChoice }
  | { kind: "cancel_run"; conversationId: string; runId: string }
  | { kind: "call_control"; action: "start" }
  | { kind: "call_control"; action: "end"; sessionId: string }
  | { kind: "call_control"; action: "mute" | "audio"; sessionId: string; enabled: boolean };

export interface AssistantCallSnapshot {
  active: boolean;
  pending: boolean;
  status: string;
  error?: string;
  sessionId?: string;
  startedAt?: number;
  muted?: boolean;
  speaker?: boolean;
}

export interface AssistantActivity {
  phase: "idle" | "thinking" | "working" | "approval" | "error";
  conversationId: string | null;
  runId: string | null;
  /** While working, the id of the newest running tool (presentation hint only). */
  toolId?: string;
}

export interface AssistantPromptReadiness {
  state: "ready" | "not_ready" | "unknown";
  reason?: "workspace_loading" | "runtime_loading" | "runtime_unavailable" | "conversation_archived";
}

export interface AssistantPresentationSnapshot {
  contractVersion: typeof ASSISTANT_PRESENTATION_CONTRACT_VERSION;
  workspace: ConversationWorkspaceClientSnapshot;
  activity: AssistantActivity;
  capabilities: { cancelRun: boolean };
  taskVoice?: TaskVoiceStatusProjection | null;
  /** Human-facing persona text, distinct from immutable canonical/tool evidence. */
  spokenMessages?: Array<{ id: string; role: "user" | "assistant"; text: string }>;
  /** Existing owner evidence only; absence of an injected source stays unknown. */
  promptReadiness?: AssistantPromptReadiness;
  call?: AssistantCallSnapshot;
}

export interface AssistantPresentation {
  getSnapshot(): AssistantPresentationSnapshot;
  subscribe(listener: () => void): () => void;
  /** Completion has the controller's meaning: remote acceptance may still be pending. */
  dispatch(command: AssistantPresentationCommand): Promise<void>;
}

/** UI affordance only; the host revalidates the original owner and native receipt. */
export function findCancellableConversationRun(runs: readonly ConversationRunSummary[]): ConversationRunSummary | undefined {
  const newest = [...runs].reverse();
  return newest.find(run => ["queued", "running", "cancelling"].includes(run.state))
    ?? newest.find(run => run.state === "interrupted" && run.harnessKind === "hermes" && run.errorCode === "native_human_outcome");
}

/** Pure visual reduction. Cursors and canonical stream sequences remain in workspace. */
export function projectAssistantActivity(snapshot: ConversationWorkspaceClientSnapshot): AssistantActivity {
  const conversationId = snapshot.activeConversationId ?? null;
  const projection = conversationId ? snapshot.projections[conversationId] : undefined;
  if (!projection) return { phase: "idle", conversationId, runId: null };
  const active = [...projection.runs].reverse().find((run) =>
    run.state === "queued" || run.state === "running" || run.state === "cancelling");
  if (active) {
    const result = { conversationId, runId: active.runId };
    if (projection.approvals.some((approval) =>
      approval.runId === active.runId && approval.status === "pending")) {
      return { ...result, phase: "approval" };
    }
    const parts = [
      ...projection.messages.filter((message) => message.runId === active.runId).flatMap((message) => message.parts),
      ...projection.streaming.filter((stream) => stream.runId === active.runId).flatMap((stream) => stream.parts),
    ];
    const runningTool = [...parts].reverse().find((part) =>
      part.kind === "tool" && (part.toolStatus === "pending" || part.toolStatus === "running"));
    if (runningTool?.kind === "tool") return { ...result, phase: "working", toolId: runningTool.toolId };
    return { ...result, phase: active.state === "cancelling" ? "working" : "thinking" };
  }
  const latest = projection.runs.at(-1);
  return {
    conversationId,
    runId: latest?.runId ?? null,
    phase: latest?.state === "error" || latest?.state === "interrupted" ? "error" : "idle",
  };
}

/** Reuse the authenticated command, approval and session owners supplied by the shell. */
export function createAssistantPresentation(source: AssistantPresentationSource): AssistantPresentation {
  return {
    getSnapshot() {
      const workspace = source.getSnapshot();
      const id = workspace.activeConversationId;
      const projection = id ? workspace.projections[id] : undefined;
      return {
        contractVersion: ASSISTANT_PRESENTATION_CONTRACT_VERSION,
        workspace,
        activity: projectAssistantActivity(workspace),
        capabilities: { cancelRun: typeof source.cancelRun === "function" },
        promptReadiness: { state: "unknown" },
        taskVoice: projection && id ? projectTaskVoiceStatus({ conversationId: id,
          runs: projection.runs, completionMessages: projection.messages,
          gate: projection.conversation.assistant?.gate, voice: source.getVoiceStatus?.() }) : null,
      };
    },
    subscribe(listener) { return source.subscribe(listener); },
    async dispatch(command) {
      switch (command.kind) {
        case "select_conversation":
          await source.selectConversation(command.conversationId);
          return;
        case "submit_prompt":
          await source.sendPrompt(command.text, command.conversationId);
          return;
        case "decide_approval":
          await source.decideApproval(command.permissionRequestId, command.decision);
          return;
        case "cancel_run":
          if (!source.cancelRun) throw new Error("This controller does not support run cancellation.");
          await source.cancelRun(command.conversationId, command.runId);
          return;
        default:
          throw new Error("Unsupported Assistant presentation command.");
      }
    },
  };
}

export { PRESENTATION_FRONTEND_EVENT, hostPersonaPresentation, connectPersonaPresentation, type PresentationFrontendPort } from './presentation/frontendBridge.js';
