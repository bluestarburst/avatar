interface ToolPart {
  kind: string;
  title?: string;
  toolId?: string;
  toolStatus?: string;
  fabricAuditId?: string | null;
}

interface Projection {
  runs: ReadonlyArray<{ runId: string; state: string }>;
  streaming: ReadonlyArray<{ runId: string; parts: ReadonlyArray<ToolPart> }>;
}

function isFabricTool(part: ToolPart): boolean {
  if (part.kind !== "tool") return false;
  return Boolean(part.fabricAuditId)
    || [part.toolId, part.title].some((value) =>
      /^mcp(?:__|_)fabric(?:__|_)/i.test(value ?? ""));
}

/** Fabric approval polling is needed only while Hermes is calling Fabric. */
export function hasActiveFabricTool(projections: ReadonlyArray<Projection>): boolean {
  return projections.some((projection) => {
    const activeRunIds = new Set(projection.runs
      .filter((run) => run.state === "queued" || run.state === "running" || run.state === "cancelling")
      .map((run) => run.runId));
    return projection.streaming.some((stream) => activeRunIds.has(stream.runId)
      && stream.parts.some((part) => isFabricTool(part)
        && (part.toolStatus === "pending"
          || part.toolStatus === "running"
          || part.toolStatus === "approval_required")));
  });
}
