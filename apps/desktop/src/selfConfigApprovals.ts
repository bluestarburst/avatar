import type { PendingApproval } from "./components/ApprovalCenter.js";
import type { HeldApproval } from "./conversationHostService.js";

/** A change an agent asked `avatar` to make, waiting for the owner. */
export interface NativeSelfConfigApproval {
  id: string;
  title: string;
  detail: string;
  /** The exact command line the agent ran. Empty for a change to files, which the summary names. */
  command: string;
  summary: Array<{ label: string; value: string }>;
}

export const SELF_CONFIG_APPROVAL_PREFIX = "self-config:";

/** The card above the composer: the command is shown exactly, once-only choices. */
export function selfConfigApproval(row: NativeSelfConfigApproval): PendingApproval {
  return {
    id: `${SELF_CONFIG_APPROVAL_PREFIX}${row.id}`,
    kind: "self-config",
    title: row.title,
    detail: row.detail,
    command: row.command,
    badge: row.command ? "Self-configuration" : "Your files",
    summary: row.summary,
  };
}

/**
 * The same requests for the account's other devices, whose card has no summary table. A change to
 * files names every one where a command would be. One too long to show whole stays on this computer.
 */
export function heldSelfConfigApprovals(rows: readonly NativeSelfConfigApproval[]): HeldApproval[] {
  return rows.map((row) => {
    const summary = row.summary.map(({ label, value }) => `${label}: ${value}`).join("\n");
    return {
      permissionRequestId: `${SELF_CONFIG_APPROVAL_PREFIX}${row.id}`,
      title: row.title,
      description: row.command ? `${row.detail}\n${summary}` : row.detail,
      command: row.command || summary,
      allowSession: false,
      allowAlways: false,
    };
  }).filter((approval) => approval.description.length <= 16_000 && approval.command.length <= 64 * 1024);
}

export function isSelfConfigApproval(approval: PendingApproval): boolean {
  return approval.kind === "self-config";
}
