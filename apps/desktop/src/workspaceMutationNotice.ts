import {
  ConversationWorkspaceRepositoryError,
} from "@assistant/core/conversation";
import type { ConversationNoticeState } from "@assistant/ui";

export interface WorkspaceMutationNotice {
  state: ConversationNoticeState;
  description: string;
}

export type WorkspaceOperation =
  | "create"
  | "load"
  | "mutate"
  | "send"
  | "cancel";

const FAILURE_DESCRIPTIONS: Record<WorkspaceOperation, string> = {
  create:
    "The conversation could not be created. Refresh the conversation list and try again.",
  load:
    "The conversation could not be loaded. Refresh the conversation list and try again.",
  mutate:
    "The conversation change could not be saved. Refresh the conversation and try again.",
  send:
    "The message could not be queued. Check the host connection and try again.",
  cancel:
    "The run could not be cancelled. Refresh the conversation and try again.",
};

/**
 * Converts repository failures to fixed presentation text. Diagnostic
 * messages and causes are intentionally ignored because native errors can
 * contain paths, prompt fragments, and database details.
 */
export function workspaceMutationNotice(
  error: unknown,
  operation: WorkspaceOperation = "mutate",
): WorkspaceMutationNotice {
  if (error instanceof ConversationWorkspaceRepositoryError) {
    if (error.code === "conflict") {
      return {
        state: "conflict",
        description:
          "This conversation changed on another device. Refresh it and try the change again.",
      };
    }
    if (["stale_host_epoch", "cursor_gap", "snapshot_required"].includes(error.code)) {
      return {
        state: "reset",
        description:
          "Conversation history changed and must be refreshed before this action can be retried.",
      };
    }
  }
  return {
    state: "failure",
    description: FAILURE_DESCRIPTIONS[operation],
  };
}
