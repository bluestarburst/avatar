const FABRIC_PROGRESS_META_KEY = "app.openrtc.fabric/progress";

export interface FabricConversationToolProgress {
  toolCallId: string;
  toolId: string;
  title: string;
  status: "running" | "completed" | "failed";
  message: string;
  parentRunId?: string;
  childRunId?: string;
  sourceHarnessId?: string;
  targetHarnessId?: string;
}

/**
 * Reduces Fabric's MCP progress metadata to the safe fields Assistant may
 * persist and synchronize. Arbitrary provider payloads and child output never
 * enter the canonical conversation through this path.
 */
export function normalizeFabricToolProgress(payload: unknown): FabricConversationToolProgress | undefined {
  const outer = record(payload);
  const meta = record(outer?._meta) ?? record(outer?.meta);
  const progress = record(meta?.[FABRIC_PROGRESS_META_KEY])
    ?? record(outer?.[FABRIC_PROGRESS_META_KEY]);
  if (!progress) return undefined;
  const structured = record(progress.structuredContent);
  if (text(structured?.toolId) !== "agent.delegate") return undefined;
  const requestId = boundedId(text(progress.requestId));
  const childRunId = boundedId(text(structured?.childRunId));
  if (!requestId || !childRunId) return undefined;
  const stage = text(progress.stage);
  const rawStatus = text(structured?.status);
  const status = stage === "child_completed" || rawStatus === "completed"
    ? "completed"
    : stage === "child_failed" || ["failed", "cancelled", "stopped"].includes(rawStatus ?? "")
      ? "failed"
      : "running";
  return {
    toolCallId: childRunId,
    toolId: "agent.delegate",
    title: "Delegated task",
    status,
    message: boundedText(text(progress.message) ?? "Delegated task is running", 512),
    parentRunId: boundedId(text(structured?.parentRunId)),
    childRunId,
    sourceHarnessId: boundedId(text(structured?.sourceHarnessId)),
    targetHarnessId: boundedId(text(structured?.targetHarnessId)),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function boundedId(value: string | undefined): string | undefined {
  return value && value.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(value) ? value : undefined;
}

function boundedText(value: string, limit: number): string {
  return value.slice(0, limit);
}
