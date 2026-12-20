import type { CanonicalConversationMessage, ConversationRunSummary } from "../conversation/workspaceProtocol.js";

export type VoiceActivityState = "idle" | "listening" | "recording" | "processing" | "error";
export type WakeActivityState = "stopped" | "listening" | "paused" | "error";

/** Caller-supplied read-only evidence. This module neither verifies nor grants host authority. */
export interface HostVoiceStatusEvidence {
  source?: "hermes" | "assistant_speech";
  supported?: boolean;
  gatewayConnected?: boolean;
  voiceState?: VoiceActivityState;
  wakeState?: WakeActivityState;
}

export interface TaskVoiceProjectionInput {
  conversationId: string;
  runs: readonly ConversationRunSummary[];
  /** Undefined means the caller has not loaded the canonical gate. Null means idle. */
  gate?: { runId: string } | null;
  completionMessages: readonly CanonicalConversationMessage[];
  voice?: HostVoiceStatusEvidence;
}

export type TaskStatusProjection =
  | { kind: "run"; taskId: string; conversationId: string; state: ConversationRunSummary["state"]; startedAt: string | null; finishedAt: string | null }
  | { kind: "completion_receipt"; taskId: string; conversationId: string; state: "delivered"; messageId: string; receivedAt: string };

export interface TaskVoiceStatusProjection {
  contractVersion: 1;
  conversationId: string;
  tasks: TaskStatusProjection[];
  gate: { state: "held" | "idle" | "unknown"; runId: string | null };
  voice: {
    source: "hermes" | "assistant_speech" | "unknown";
    evidence: "caller_supplied" | "absent";
    support: "supported" | "unsupported" | "unknown";
    connection: "connected" | "disconnected" | "unknown";
    state: VoiceActivityState | "unknown" | "unsupported";
    wake: WakeActivityState | "unknown" | "unsupported";
  };
}

/** Read-only reduction of canonical transcript and explicit host status evidence. */
export function projectTaskVoiceStatus(input: TaskVoiceProjectionInput): TaskVoiceStatusProjection {
  const tasks: TaskStatusProjection[] = [];
  const seenRuns = new Set<string>();
  for (const run of input.runs) {
    if (run.conversationId !== input.conversationId || seenRuns.has(run.runId)) continue;
    seenRuns.add(run.runId);
    tasks.push({ kind: "run", taskId: run.runId, conversationId: run.conversationId,
      state: run.state, startedAt: run.startedAt, finishedAt: run.finishedAt });
  }
  const seenMessages = new Set<string>();
  for (const message of input.completionMessages) {
    if (message.conversationId !== input.conversationId || seenMessages.has(message.messageId)
      || !message.messageId.startsWith("hermes-completion:") || message.role !== "assistant"
      || message.runId !== null || message.status !== "final" || message.finalizedAt === null) continue;
    seenMessages.add(message.messageId);
    // The receipt proves delivery of harness prose, not successful execution of a named child task.
    tasks.push({ kind: "completion_receipt", taskId: message.messageId, conversationId: message.conversationId,
      state: "delivered", messageId: message.messageId, receivedAt: message.finalizedAt });
  }
  const evidence = input.voice;
  const support = evidence?.supported === true ? "supported" : evidence?.supported === false ? "unsupported" : "unknown";
  const connection = evidence?.gatewayConnected === true ? "connected"
    : evidence?.gatewayConnected === false ? "disconnected" : "unknown";
  const source = evidence?.source ?? "unknown";
  const statusAvailable = source !== "unknown" && support === "supported" && connection === "connected";
  return {
    contractVersion: 1,
    conversationId: input.conversationId,
    tasks,
    gate: { state: input.gate === undefined ? "unknown" : input.gate === null ? "idle" : "held", runId: input.gate?.runId ?? null },
    voice: { source, evidence: evidence ? "caller_supplied" : "absent", support, connection,
      state: support === "unsupported" ? "unsupported" : statusAvailable ? evidence?.voiceState ?? "unknown" : "unknown",
      wake: support === "unsupported" ? "unsupported" : statusAvailable ? evidence?.wakeState ?? "unknown" : "unknown" },
  };
}
