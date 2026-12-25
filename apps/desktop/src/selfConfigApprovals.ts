import type { PendingApproval } from "./components/ApprovalCenter.js";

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

export function isSelfConfigApproval(approval: PendingApproval): boolean {
  return approval.kind === "self-config";
}
