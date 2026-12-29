import { openApproval, type ConversationWorkspaceClientSnapshot } from "@assistant/core/conversation";

type Row = ConversationWorkspaceClientSnapshot["projections"][string];
type Run = Row["runs"][number];

// An earlier installation may be the sole signer of an abandoned task.
// A local dismissal never rewrites its run state or asserts that Hermes stopped.
export function staleTaskKey(row: Row, run: Run, local: string | undefined, online: ReadonlySet<string>, now: number) {
  const task = (row.conversation as { task?: { startedByDeviceId?: string } }).task;
  const owner = task?.startedByDeviceId;
  const age = now - Date.parse(run.startedAt ?? "");
  if (!local || !owner || owner === local || online.has(owner) || owner !== run.requestedByDeviceId ||
      !run.runId.startsWith("bot:") || run.state !== "running" || !(age >= 86400000) ||
      row.streaming.length || row.approvals.some(openApproval)) return undefined;
  return JSON.stringify(["avatar.dismissed-task.v1", local, owner, run.conversationId, run.runId, run.startedAt]);
}
