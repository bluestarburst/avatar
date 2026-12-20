/**
 * Hermes 0.21.5 permissions.py/edit_approval.py close synthetic permission
 * bubbles through tool_call_update. These IDs describe an approval, not a
 * second tool execution. Use one instance per prompt; keep real tool IDs and
 * the request's RPC ID unchanged.
 */
export class HermesAcpPermissionLifecycle {
  private readonly permissionIds = new Set<string>();
  private readonly executionIds = new Set<string>();
  private overflowed = false;

  observe(kind: string, payload: unknown): boolean {
    if (this.overflowed) return false;
    const value = record(payload);
    if (!value) return false;
    if (kind === "permission_request") {
      const tool = record(record(value.params)?.toolCall);
      const id = tool?.toolCallId;
      const synthetic = typeof id === "string" && (
        (tool?.kind === "edit" && /^edit-approval-[0-9]{1,20}$/.test(id))
        || (tool?.kind === "execute" && /^perm-check-[0-9]{1,20}$/.test(id))
      );
      if (synthetic && !this.executionIds.has(id)) this.permissionIds.add(id);
    } else if (value.sessionUpdate === "tool_call" && typeof value.toolCallId === "string") {
      this.executionIds.add(value.toolCallId);
      this.permissionIds.delete(value.toolCallId);
    }
    // Unknown/overflowed protocol traffic is preserved, never guessed into an
    // approval. This bound changes projection only, not permission decisions.
    if (this.permissionIds.size + this.executionIds.size > 1_024) {
      this.permissionIds.clear();
      this.executionIds.clear();
      this.overflowed = true;
      return false;
    }
    return kind === "tool_call_update"
      && value.sessionUpdate === "tool_call_update"
      && typeof value.toolCallId === "string"
      && this.permissionIds.has(value.toolCallId)
      && (value.status === "completed" || value.status === "failed" || value.status === "cancelled");
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
