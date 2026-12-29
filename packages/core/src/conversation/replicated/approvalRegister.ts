import type { ApprovalStateEvent } from "../replicatedHistoryContract.js";
import { conversationApprovalSummarySchema, type ConversationApprovalSummary } from "../workspaceProtocol.js";

export type ApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny_once" | "deny_always" | "cancel";

/** The choices an approval card offers: Hermes' own once, session, always and deny. */
export type ApprovalChoice = "allow_once" | "allow_session" | "allow_always" | "deny_once";

/** The choice a register holds while it still awaits the harness's confirmation. */
export function recordedApprovalChoice(status: ApprovalStateEvent["status"] | undefined): ApprovalChoice | undefined {
  if (status === "allowed_once") return "allow_once";
  if (status === "allowed_session") return "allow_session";
  if (status === "allowed_always") return "allow_always";
  return status === "denied_once" ? "deny_once" : undefined;
}

/** Waiting for the owner, or decided and not yet confirmed by whoever asked. Anything else is history. */
export function openApproval(approval: { status: ApprovalStateEvent["status"] }): boolean {
  return approval.status === "pending" || recordedApprovalChoice(approval.status) !== undefined;
}

/** A decision as the executor receives it: a command bound to the exact action it asked about. */
export interface ApprovalDecisionCommand {
  commandId: string;
  subjectDigest: string;
  runId: string;
  approvalSubjectDigest: string;
  senderDeviceId: string;
  decision: ApprovalDecision;
  decidedAtMs: number;
}

/** A decision on one approval of one thread. */
export type DecideApprovalInput = ApprovalDecisionCommand & { conversationId: string; permissionRequestId: string };

export interface ApprovalDecisionResult {
  duplicate: boolean;
  action: "approval.applied";
  conversationId: string;
  permissionRequestId: string;
  approval: ConversationApprovalSummary;
}

export function approvalStatusFor(decision: ApprovalDecision): ApprovalStateEvent["status"] {
  if (decision === "allow_once") return "allowed_once";
  if (decision === "allow_session") return "allowed_session";
  if (decision === "allow_always") return "allowed_always";
  if (decision === "deny_once") return "denied_once";
  return decision === "deny_always" ? "denied_always" : "cancelled";
}

/** The shape the approval UIs read, from the executor's register. */
export function approvalSummary(register: ApprovalStateEvent): ConversationApprovalSummary {
  return conversationApprovalSummarySchema.parse({
    permissionRequestId: register.permissionRequestId,
    conversationId: register.conversationId,
    runId: register.runId,
    toolCallId: register.toolCallId,
    approvalSubjectDigest: register.approvalSubjectDigest,
    title: register.title,
    description: register.description,
    command: register.command,
    allowSession: register.allowSession,
    allowAlways: register.allowAlways,
    status: register.status,
    requestedAt: new Date(register.requestedAtMs).toISOString(),
    decidedAt: register.decidedAtMs === null ? null : new Date(register.decidedAtMs).toISOString(),
    decidedByDeviceId: register.decidedByDeviceId,
    fabricAuditId: null,
  });
}

/** Register summaries for the executors this device can actually send a decision to. */
export function approvalSummaries(
  registers: readonly ApprovalStateEvent[],
  executorDeviceId: string,
): ConversationApprovalSummary[] {
  return registers.flatMap(register => {
    if (register.executorDeviceId !== executorDeviceId) return [];
    try {
      return [approvalSummary(register)];
    } catch {
      return [];
    }
  });
}

/** The decision a register already holds, as the command that made it. */
export function savedApprovalDecision(register: ApprovalStateEvent): ApprovalDecisionCommand | undefined {
  const decision = recordedApprovalChoice(register.status);
  if (!decision || register.decidedAtMs === null || !register.decisionCommandId || !register.decisionDigest
    || !register.decidedByDeviceId) return undefined;
  return {
    commandId: register.decisionCommandId, subjectDigest: register.decisionDigest, runId: register.runId,
    approvalSubjectDigest: register.approvalSubjectDigest, senderDeviceId: register.decidedByDeviceId,
    decision, decidedAtMs: register.decidedAtMs,
  };
}

/**
 * Apply a decision command to a register. The same command redelivered returns the
 * register unchanged; a saved decision is delivery intent, not perpetual authority,
 * so the run must still be running until the harness has confirmed it.
 */
export function decideApprovalRegister(
  register: ApprovalStateEvent,
  input: ApprovalDecisionCommand,
  runIsRunning: boolean,
): ApprovalStateEvent {
  const replay = register.decisionCommandId === input.commandId;
  if (replay && register.decisionDigest !== input.subjectDigest) throw new Error("Command id was reused with different content.");
  if (register.runId !== input.runId || register.approvalSubjectDigest !== input.approvalSubjectDigest) {
    throw new Error("Approval decision does not match its requested action.");
  }
  if (replay) {
    if (register.decidedByDeviceId !== input.senderDeviceId) {
      throw new Error("Approval decision does not match its saved command.");
    }
    // A confirmed decision is only acknowledged again; nothing runs for it.
    if (register.status === "applied") return register;
  }
  if (!runIsRunning) throw new Error("The response that requested this approval is no longer running.");
  if (replay) {
    if (register.status !== approvalStatusFor(input.decision)) throw new Error("Approval decision does not match its saved choice.");
    return register;
  }
  if (register.status !== "pending") throw new Error("Approval has already been decided.");
  if (register.title === "Computer control" && (input.decision === "allow_session"
    || input.decision === "allow_always" || input.decision === "deny_always")) {
    throw new Error("Hermes computer control permissions are one-use decisions.");
  }
  if ((input.decision === "allow_session" && !register.allowSession)
    || (input.decision === "allow_always" && !register.allowAlways)) {
    throw new Error("Hermes did not offer this approval choice.");
  }
  return {
    ...register,
    status: approvalStatusFor(input.decision),
    decidedAtMs: input.decidedAtMs,
    decidedByDeviceId: input.senderDeviceId,
    decisionCommandId: input.commandId,
    decisionDigest: input.subjectDigest,
  };
}
